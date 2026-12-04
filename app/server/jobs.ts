import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { ContentUnavailableError, FetchError, type CatalogChapter } from "../../src/adapters/types";
import { SpeechEngineError } from "../../src/speech/SpeechEngine";
import type { GenerationMode, JobInfo, JobKind, JobReason, JobStatus, JobsOverview, PageProvider, ProviderBlock } from "../shared/api";
import type { Db } from "./db";
import type { Ffmpeg } from "./audio/ffmpeg";
import { incompleteError, type SiteSource } from "./site/source";
import { BLOCKING_CODES, describeError, type Tts } from "./tts";
import { bookCatalog, type ChapterAudioRow, type ChapterPart, type Library } from "./library";

interface JobRow {
  id: number;
  kind: JobKind;
  book_id: string;
  target: string;
  title: string;
  profile: string;
  generation_mode: GenerationMode;
  reason: JobReason;
  priority: number;
  status: JobStatus;
  progress: number;
  message: string | null;
  error: string | null;
  attempts: number;
  not_before: number;
  /** 1: the user confirmed voicing the chapter even if its text is incomplete. */
  partial: number;
  created_at: number;
  updated_at: number;
}

export const PRIORITY: Record<JobReason, number> = { manual: 10, follow: 50 };
/** Reader requests (someone is listening) go before any job. */
export const READER_PRIORITY = 100;
const MAX_ATTEMPTS = 5;
const PAUSED_KEY = "server.jobsPaused";

/**
 * What jobs wait for: something only the user can fix (a key, a bot check)
 * until settings change, or a speech service that is down for now until its
 * `retryAt`.
 */
export type BlockKey = PageProvider | "site";

class Cancelled extends Error {}
/** The queue was paused mid-chapter: the job waits, keeping the segments made so far. */
class Paused extends Error {}

/**
 * Background work: a queue of chapter (voice), text (download) and export jobs in the
 * database, run one at a time. Failures that need the user block the
 * service until settings change; quota waits for the reset; a speech service
 * that is down is tried again by the first queued job until it works.
 */
export class Jobs {
  private blocked: Partial<Record<BlockKey, ProviderBlock>> = {};
  private running = new Set<number>();
  private compaction?: Promise<number>;
  /** Chapter files compaction looked at (each once per run of the server). */
  private compactSeen = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  /** A look for work is queued (see kick). */
  private kicked = false;
  private stopped = false;
  private listeners: (() => void)[] = [];
  /** Writes a chapter's text into the library (see Backup.saveChapter). */
  private saveText: (bookId: string, chapterId: string) => Promise<unknown> = async () => undefined;

  constructor(
    private readonly db: Db,
    private readonly source: SiteSource,
    private readonly tts: Tts,
    private readonly library: Library,
    private readonly ffmpeg: Ffmpeg,
    private readonly now: () => number = Date.now,
  ) {
    // Interrupted by a restart: run again.
    this.db.run("update jobs set status = 'queued' where status = 'running'");
  }

  get paused(): boolean {
    return this.db.getKv(PAUSED_KEY) === "1";
  }

  setPaused(paused: boolean): void {
    this.db.setKv(PAUSED_KEY, paused ? "1" : undefined);
    if (!paused) this.kick();
  }

  /** Clears blocks (settings changed) and looks for work. */
  unblock(): void {
    this.blocked = {};
    this.kick();
  }

  setTextSaver(fn: (bookId: string, chapterId: string) => Promise<unknown>): void {
    this.saveText = fn;
  }

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  private changed(): void {
    this.listeners.forEach((fn) => fn());
  }

  // -------------------------------------------------------------------------
  // Queue

  private active(bookId: string, kind: JobKind, target: string, profile = "", mode: GenerationMode = "missing"): JobRow | undefined {
    return this.db.get<JobRow>(
      `select * from jobs where book_id = ? and kind = ? and target = ? and generation_mode = ?
       and (profile = ? or (kind = 'chapter' and generation_mode = 'missing')) and status in ('queued', 'running')`,
      bookId,
      kind,
      target,
      mode,
      profile,
    );
  }

  /**
   * Queues a chapter (no-op when one is already queued; a manual request raises its priority).
   * `partial`: the user confirmed voicing it even when the site sends only part of its text.
   */
  enqueueChapter(bookId: string, chapterId: string, title: string, reason: JobReason, partial = false, mode: GenerationMode = "missing"): number {
    const profile = this.tts.captureProfile();
    const existing = this.active(bookId, "chapter", chapterId, profile, mode);
    if (existing) {
      if (PRIORITY[reason] > existing.priority) {
        this.db.run("update jobs set priority = ?, reason = ? where id = ?", PRIORITY[reason], reason, existing.id);
      }
      if (partial && !existing.partial) this.db.run("update jobs set partial = 1 where id = ?", existing.id);
      return existing.id;
    }
    const id = this.insert("chapter", bookId, chapterId, title, reason, partial, profile, mode);
    this.kick();
    return id;
  }

  /** Queues downloading a chapter's text into the library (no-op when queued; a manual request raises its priority). */
  enqueueText(bookId: string, chapterId: string, title: string, reason: JobReason = "manual"): number {
    const existing = this.active(bookId, "text", chapterId);
    if (existing) {
      if (PRIORITY[reason] > existing.priority) {
        this.db.run("update jobs set priority = ?, reason = ? where id = ?", PRIORITY[reason], reason, existing.id);
      }
      return existing.id;
    }
    const id = this.insert("text", bookId, chapterId, title, reason);
    this.kick();
    return id;
  }

  enqueueExport(bookId: string, volumeIndex: number, title: string, version = ""): number {
    const existing = this.active(bookId, "export", String(volumeIndex), version);
    if (existing) return existing.id;
    const id = this.insert("export", bookId, String(volumeIndex), title, "manual", false, version);
    this.kick();
    return id;
  }

  /** Fill holes in an otherwise generated volume, without generating unread volumes. */
  recoverChapters(bookId: string, recovered: CatalogChapter[]): void {
    const book = this.library.book(bookId);
    const profile = this.tts.profile();
    if (!book || !profile) return;
    const audio = new Set(this.library.chapterAudio(bookId).filter((r) => this.library.available(r)).map((r) => r.chapter_id));
    const ready = (id: string) => audio.has(id);
    const recoveredIds = new Set(recovered.map((c) => c.chapterId));
    // Never on its own for a chapter known to be incomplete (see Planner.plan).
    const cached = this.source.cachedChapters(bookId);
    for (const volume of bookCatalog(book)?.volumes ?? []) {
      const other = volume.chapters.filter((c) => c.chapterId && !recoveredIds.has(c.chapterId));
      if (!other.length || !other.every((c) => ready(c.chapterId!))) continue;
      for (const chapter of volume.chapters) {
        if (chapter.chapterId && recoveredIds.has(chapter.chapterId) && !ready(chapter.chapterId) && !cached.get(chapter.chapterId)?.incomplete) {
          this.enqueueChapter(bookId, chapter.chapterId, chapter.title, "manual");
        }
      }
    }
  }

  private insert(kind: JobKind, bookId: string, target: string, title: string, reason: JobReason, partial = false, profile = "", mode: GenerationMode = "missing"): number {
    const t = this.now();
    return this.db.run(
      `insert into jobs (kind, book_id, target, title, profile, reason, priority, status, partial, created_at, updated_at, generation_mode)
       values (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      kind,
      bookId,
      target,
      title,
      profile,
      reason,
      PRIORITY[reason],
      partial ? 1 : 0,
      t,
      t,
      mode,
    ).lastInsertRowid;
  }

  cancel(id: number): void {
    this.db.run(
      "update jobs set status = 'cancelled', updated_at = ? where id = ? and status in ('queued', 'running')",
      this.now(),
      id,
    );
    this.changed();
  }

  /** Cancels a book's waiting follow jobs outside `keep` (the reading position moved). */
  cancelFollow(bookId: string, keep: Set<string>): void {
    const rows = this.db.all<JobRow>(
      "select * from jobs where book_id = ? and kind = 'chapter' and reason = 'follow' and status = 'queued'",
      bookId,
    );
    this.db.tx(() => {
      for (const r of rows) if (!keep.has(r.target)) this.cancel(r.id);
    });
  }

  cancelAudio(bookId: string, chapterId?: string, version?: string): void {
    for (const job of this.db.all<JobRow>("select * from jobs where book_id = ? and kind = 'chapter' and status in ('queued', 'running')", bookId)) {
      if ((chapterId === undefined || job.target === chapterId) && (version === undefined || job.profile === version)) this.cancel(job.id);
    }
  }

  cancelBook(bookId: string): void {
    this.db.tx(() => {
      for (const r of this.db.all<JobRow>("select id from jobs where book_id = ? and status in ('queued', 'running')", bookId)) {
        this.cancel(r.id);
      }
    });
  }

  retry(id: number): void {
    this.db.run(
      `update jobs set status = 'queued', attempts = 0, not_before = 0, error = null, message = null, updated_at = ?
       where id = ? and status in ('failed', 'cancelled', 'queued')`,
      this.now(),
      id,
    );
    this.unblock();
  }

  /** Removes finished jobs from the list. */
  clear(): void {
    this.db.run("delete from jobs where status in ('done', 'failed', 'cancelled')");
    this.changed();
  }

  private info(r: JobRow & { book_title?: string }): JobInfo {
    return {
      id: r.id,
      kind: r.kind,
      bookId: r.book_id,
      bookTitle: r.book_title ?? "",
      target: r.target,
      title: r.title,
      reason: r.reason,
      status: r.status,
      progress: r.progress,
      message: r.message ?? undefined,
      error: r.error ?? undefined,
      notBefore: r.not_before > this.now() ? r.not_before : undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  overview(limit = 300): JobsOverview {
    const rows = this.db.all<JobRow & { book_title: string }>(
      `select jobs.*, coalesce(books.title, '') as book_title from jobs left join books on books.id = jobs.book_id
       order by case jobs.status when 'running' then 0 when 'queued' then 1 else 2 end,
       case when jobs.status in ('running', 'queued') then -jobs.priority else 0 end,
       case when jobs.status in ('running', 'queued') then jobs.id else -jobs.updated_at end
       limit ?`,
      limit,
    );
    const counts: Record<JobStatus, number> = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
    for (const c of this.db.all<{ status: JobStatus; n: number }>("select status, count(*) as n from jobs group by status")) {
      counts[c.status] = c.n;
    }
    return { paused: this.paused, blocked: this.blocked, jobs: rows.map((r) => this.info(r)), counts };
  }

  // -------------------------------------------------------------------------
  // Worker

  start(): void {
    this.stopped = false;
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /**
   * Looks for work now. Kicks before that look come to one (queueing a
   * whole book kicks once per chapter).
   */
  kick(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.kicked) {
      this.kicked = true;
      queueMicrotask(() => {
        this.kicked = false;
        void this.tick();
      });
    }
    this.changed();
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), Math.max(1000, Math.min(ms, 10 * 60_000)));
    this.timer.unref?.();
  }

  /** Next runnable job of a kind, if any (skipping blocked services). */
  private nextJob(kind: JobKind): JobRow | undefined {
    const rows = this.db.all<JobRow>(
      "select * from jobs where status = 'queued' and kind = ? and not_before <= ? order by priority desc, id limit 50",
      kind,
      this.now(),
    );
    if (kind === "export") return rows[0];
    if (this.blocked.site) return undefined;
    if (kind === "text") return rows[0];
    return rows.find((job) => {
      const provider = this.tts.parseProfileId(job.profile)?.provider;
      const block = provider && this.blocked[provider];
      return !block || (block.retryAt ?? Infinity) <= this.now();
    });
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (!this.paused) {
      for (const kind of ["chapter", "text", "export"] as JobKind[]) {
        // One job of each kind at a time.
        if ([...this.running].some((id) => this.db.get<JobRow>("select kind from jobs where id = ?", id)?.kind === kind)) continue;
        const job = this.nextJob(kind);
        if (job) void this.run(job);
      }
    }
    if (!this.running.size) void this.compact().catch(() => undefined);
    const waiting = [
      this.db.get<{ t: number | null }>("select min(not_before) as t from jobs where status = 'queued' and not_before > ?", this.now())?.t,
      ...Object.values(this.blocked).map((b) => b?.retryAt),
    ].filter((t): t is number => !!t && t > this.now());
    this.schedule(waiting.length ? Math.min(...waiting) - this.now() : 60_000);
  }

  private update(id: number, fields: Partial<Pick<JobRow, "status" | "progress" | "message" | "error" | "attempts" | "not_before">>): void {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (!keys.length) return;
    this.db.run(
      `update jobs set ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? where id = ?`,
      ...keys.map((k) => fields[k] ?? null),
      this.now(),
      id,
    );
    this.changed();
  }

  private checkCancelled(id: number): void {
    if (this.db.get<{ status: string }>("select status from jobs where id = ?", id)?.status !== "running") throw new Cancelled();
  }

  private async run(job: JobRow): Promise<void> {
    this.running.add(job.id);
    this.update(job.id, { status: "running", progress: 0, message: null, error: null });
    try {
      if (job.kind === "chapter") await this.runChapter(job);
      else if (job.kind === "text") await this.runText(job);
      else await this.runExport(job);
      if (this.db.get<{ status: string }>("select status from jobs where id = ?", job.id)?.status === "running") {
        this.update(job.id, { status: "done", progress: 1 });
        // A speech service that was down is back.
        const provider = this.tts.parseProfileId(job.profile)?.provider;
        if (job.kind === "chapter" && provider && this.blocked[provider]?.retryAt) delete this.blocked[provider];
      }
    } catch (err) {
      if (err instanceof Paused) this.update(job.id, { status: "queued", message: "已暂停（已生成的段落会保留）" });
      else if (!(err instanceof Cancelled)) this.failed(job, err);
    } finally {
      this.running.delete(job.id);
      this.kick();
    }
  }

  private block(key: BlockKey, code: string, message: string): void {
    this.blocked[key] = { code, message, since: this.now() };
  }

  /**
   * The speech service is down for now. Its jobs wait, then the first in the
   * queue tries again: after as long as it has been down, from 2 minutes up
   * to 30, until it works.
   */
  private down(provider: PageProvider, code: string, message: string): void {
    const t = this.now();
    const since = this.blocked[provider]?.since ?? t;
    this.blocked[provider] = { code, message, since, retryAt: t + Math.min(30 * 60_000, Math.max(2 * 60_000, t - since)) };
  }

  /** Decides what a failure means: wait for the user, wait for a quota, retry later or give up. */
  private failed(job: JobRow, err: unknown): void {
    const attempts = job.attempts + 1;
    const provider = this.tts.parseProfileId(job.profile)?.provider;
    if (err instanceof SpeechEngineError && provider) {
      const message = describeError(provider, err.code);
      if (BLOCKING_CODES.has(err.code)) {
        this.block(provider, err.code, message);
        this.update(job.id, { status: "queued", message: `等待设置：${message}` });
        return;
      }
      if (err.code === "quota") {
        this.update(job.id, { status: "queued", message, not_before: nextQuotaReset(this.now()) });
        return;
      }
      if (["throttled", "server", "network"].includes(err.code)) {
        this.down(provider, err.code, message);
        this.update(job.id, { status: "queued", message });
        return;
      }
      if (err.code === "empty" && attempts < MAX_ATTEMPTS) {
        this.update(job.id, { status: "queued", attempts, message, not_before: this.now() + 60_000 * 2 ** attempts });
        return;
      }
      this.update(job.id, { status: "failed", attempts, error: message, message: null });
      return;
    }
    if (err instanceof FetchError && err.challenge) {
      const message = "站点要求人机验证：请在设置中填写 Cookie 或配置 FlareSolverr";
      this.block("site", "challenge", message);
      this.update(job.id, { status: "queued", message });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[jobs] #${job.id} failed`, message);
    // The site's "content failed to load" page may go away: retry later like a network error.
    if (attempts < MAX_ATTEMPTS && (err instanceof FetchError || err instanceof ContentUnavailableError || /ENOSPC|EBUSY|EAGAIN/.test(message))) {
      this.update(job.id, { status: "queued", attempts, message, not_before: this.now() + 60_000 * 2 ** attempts });
      return;
    }
    this.update(job.id, { status: "failed", attempts, error: message, message: null });
  }

  // -------------------------------------------------------------------------
  // Chapter

  private async runChapter(job: JobRow): Promise<void> {
    const book = this.library.book(job.book_id);
    if (!book) throw new Error("书籍已删除");
    const ready = () => this.library.versions(book.id, job.target).some((v) => job.generation_mode === "missing" || v.id === job.profile);
    if (ready()) return;
    const profile = this.tts.parseProfileId(job.profile);
    if (!profile || (profile.provider === "gemini" && profile.style === undefined)) {
      throw new Error("任务的生成配置已无法还原，请取消后重新提交");
    }
    const profileId = job.profile;

    this.update(job.id, { message: "获取正文…" });
    const pages = await this.source.chapterPages(book.id, job.target, (n) =>
      this.update(job.id, { message: `获取正文（第 ${n} 页）…` }),
      true,
    );
    this.checkCancelled(job.id);
    if (ready()) return;
    // Never voice a chapter the site sent only part of (wait and ask again),
    // unless the user confirmed it.
    const partial = pages.find((p) => p.incomplete);
    if (partial && !job.partial) throw incompleteError(partial);
    const parts = this.tts.parts(profile.provider, pages);
    if (!parts.length) {
      this.library.markSilent(book.id, job.target, profileId);
      return;
    }
    const segments: ChapterPart[] = [];
    const total = parts.reduce((n, p) => n + p.join("").length, 0);
    let done = 0;
    for (const [i, texts] of parts.entries()) {
      this.checkCancelled(job.id);
      if (this.paused && !this.tts.stored(profile.provider, this.tts.key(profile.provider, this.tts.config(profile.provider, profile), texts))) {
        throw new Paused();
      }
      this.update(job.id, { message: `生成语音 ${i + 1}/${parts.length}` });
      const seg = await this.tts.segment(profile.provider, texts, {
        voice: profile,
        priority: job.priority,
        onStatus: (msg) => this.update(job.id, { message: msg }),
      });
      segments.push({ provider: profile.provider, key: this.tts.key(profile.provider, this.tts.config(profile.provider, profile), texts), audio: seg });
      done += texts.join("").length;
      this.update(job.id, { progress: (done / total) * 0.95 });
    }
    this.checkCancelled(job.id);
    this.update(job.id, { message: "合成章节文件…" });
    if (!(await this.ffmpeg.check())) throw new Error("未找到 ffmpeg，无法合成章节文件");
    await this.library.assemble(book, job.target, segments, profileId);
    this.update(job.id, { message: null });
  }

  // -------------------------------------------------------------------------
  // Text

  /** Fetches a chapter's pages (those not cached yet) and writes its text into the library. */
  private async runText(job: JobRow): Promise<void> {
    const book = this.library.book(job.book_id);
    if (!book) throw new Error("书籍已删除");
    this.update(job.id, { message: "获取正文…" });
    const pages = await this.source.chapterPages(book.id, job.target, (n) =>
      this.update(job.id, { message: `获取正文（第 ${n} 页）…`, progress: Math.min(0.9, n / (n + 1)) }),
      true,
    );
    this.checkCancelled(job.id);
    this.update(job.id, { message: "存入书库…", progress: 0.95 });
    // What the site sent is kept either way; an incomplete chapter is asked for again later.
    await this.saveText(book.id, job.target);
    if (!this.source.cachedChapterPages(book.id, job.target).complete) throw new Error("网站返回的页面不是本章");
    const partial = pages.find((p) => p.incomplete);
    if (partial) throw incompleteError(partial);
    this.update(job.id, { message: null });
  }

  // -------------------------------------------------------------------------
  // Compaction

  /**
   * Chapter files made before segments were kept inside them: their segments
   * still have their own copy. While no job runs, matching copies become
   * ranges of the saved MP3; the complete file is never rewritten.
   * Returns how many chapters were done.
   */
  compact(): Promise<number> {
    this.compaction ??= this.compactAll().finally(() => (this.compaction = undefined));
    return this.compaction;
  }

  private async compactAll(): Promise<number> {
    const rows = this.db.all<ChapterAudioRow>(
      `select * from chapter_audio a where file != ''
       and not exists (select 1 from segments s where s.file = a.file and s.start is not null)`,
    );
    let done = 0;
    for (const row of rows) {
      if (this.stopped || this.running.size) break;
      const seen = `${row.book_id}/${row.chapter_id}/${row.profile}/${row.updated_at}`;
      if (this.compactSeen.has(seen)) continue;
      this.compactSeen.add(seen);
      if (await this.compactChapter(row).catch(() => false)) done++;
      // Yield to requests between chapters.
      await new Promise((r) => setTimeout(r, 100));
    }
    return done;
  }

  private async compactChapter(row: ChapterAudioRow): Promise<boolean> {
    const book = this.library.book(row.book_id);
    const voice = this.tts.parseProfileId(row.profile);
    if (!book || !voice || !existsSync(this.library.abs(row.file))) return false;
    const { pages, complete } = this.source.cachedChapterPages(book.id, row.chapter_id);
    if (!complete) return false;
    const segments: ChapterPart[] = [];
    for (const texts of this.tts.parts(voice.provider, pages)) {
      const key = this.tts.keyIn(row.profile, texts);
      const audio = this.tts.stored(voice.provider, key);
      if (!audio || audio.start !== undefined) return false;
      segments.push({ provider: voice.provider, key, audio });
    }
    if (!segments.length) return false;
    return !!(await this.library.assemble(book, row.chapter_id, segments, row.profile, true));
  }

  // -------------------------------------------------------------------------
  // Export

  private async runExport(job: JobRow): Promise<void> {
    const book = this.library.book(job.book_id);
    if (!book) throw new Error("书籍已删除");
    if (!(await this.ffmpeg.check())) throw new Error("未找到 ffmpeg，无法导出");
    const vi = Number(job.target);
    const volume = bookCatalog(book)?.volumes[vi];
    if (!volume) throw new Error("该卷不在目录中");
    const parts: { title: string; file: string; duration: number }[] = [];
    const missing: string[] = [];
    for (const c of volume.chapters) {
      if (!c.chapterId) continue;
      const row = this.library.audio(book.id, c.chapterId, job.profile || undefined);
      if (row && !row.file) continue;
      if (!row || !existsSync(this.library.abs(row.file))) {
        missing.push(c.title);
        continue;
      }
      const duration = row.duration ?? (await this.ffmpeg.duration(this.library.abs(row.file))) ?? 0;
      parts.push({ title: c.title, file: this.library.abs(row.file), duration });
    }
    if (missing.length) throw new Error(`还有 ${missing.length} 章没有语音（${missing.slice(0, 3).join("、")}…）`);
    if (!parts.length) throw new Error("该卷没有可导出的语音");
    let t = 0;
    const chapters = parts.map((p) => {
      const mark = { title: p.title, start: t, end: t + p.duration };
      t += p.duration;
      return mark;
    });
    const out = this.library.exportFile(book.id, vi, job.profile || undefined);
    const tmp = `${out}.tmp.m4b`;
    await mkdir(dirname(out), { recursive: true });
    this.update(job.id, { message: `编码 ${parts.length} 章…`, progress: 0.1 });
    const cover = this.library.volumeCover(book, vi) ?? this.library.coverFile(book.id);
    try {
      await this.ffmpeg.m4b(
        parts.map((p) => p.file),
        chapters,
        tmp,
        { title: `${book.title} ${volume.title}`.trim(), album: book.title, artist: book.author, genre: "Audiobook" },
        { list: `${tmp}.txt`, meta: `${tmp}.meta` },
        existsSync(cover) ? cover : undefined,
      );
      this.checkCancelled(job.id);
      await rename(tmp, out);
    } finally {
      await rm(tmp, { force: true });
      await rm(`${tmp}.txt`, { force: true });
      await rm(`${tmp}.meta`, { force: true });
    }
    this.update(job.id, { message: null });
  }
}

/** Free-tier daily quotas reset at midnight Pacific time; wait until shortly after. */
export function nextQuotaReset(now: number): number {
  const d = new Date(now);
  // 08:05 UTC is 00:05 PST / 01:05 PDT: after the reset either way.
  const reset = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8, 5);
  return reset > now ? reset : reset + 86400_000;
}
