// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../../app/server/config";
import { createServices } from "../../app/server/services";
import { createApp } from "../../app/server/http";
import type { ChapterAudioManifest, ServerSettings } from "../../app/shared/api";
import type { ChapterBackup } from "../../app/server/backup";
import type { PageContent } from "../../src/adapters/types";
import type { HttpRequest } from "../../src/utils/http";

const opened: ReturnType<typeof createServices>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) {
    s.jobs.stop();
    for (let n = 0; s.jobs.overview().counts.running && n < 100; n++) await new Promise((r) => setTimeout(r, 10));
    await s.backup.idle();
    s.db.close();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "bili-versions-"));
  dirs.push(dir);
  const file = join(dir, "tone.mp3");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=1", "-b:a", "32k", file]);
  const tone = readFileSync(file);
  const requests: { url: string; body: unknown; model?: string }[] = [];
  const remote: string[] = [];
  let duringRequest: (() => void) | undefined;
  const config = loadConfig({ DATA_DIR: join(dir, "data"), LIBRARY_DIR: join(dir, "library"), FISH_API_KEY: "fixture" }, dir);
  const s = createServices(config, "test", {
    fetch: async (url) => { remote.push(url); throw new Error("offline fixture"); },
    request: async (req: HttpRequest) => {
      requests.push({ url: req.url, body: req.body && JSON.parse(req.body), model: req.headers?.model });
      duringRequest?.();
      return { status: 200, headers: { "content-type": "audio/mpeg" }, body: tone.buffer.slice(tone.byteOffset, tone.byteOffset + tone.byteLength) as ArrayBuffer };
    }, sleep: async () => undefined,
  });
  opened.push(s);
  s.jobs.setPaused(true);
  s.db.run("insert into books(id,title,author,catalog,added_at,follow) values(?,?,?,?,1,1)", "10", "书", "作者",
    JSON.stringify({ bookId: "10", volumes: [{ title: "卷", chapters: [{ chapterId: "100", title: "第一章" }, { chapterId: "101", title: "第二章" }] }] }));
  for (const chapter of ["100", "101"]) {
    const page: PageContent = { bookId: "10", bookTitle: "书", chapterId: chapter, chapterTitle: "第一章", pageIndex: 0,
      url: `https://www.bilinovel.com/novel/10/${chapter}.html`, chapterUrl: `https://www.bilinovel.com/novel/10/${chapter}.html`,
      nextType: "end", paragraphs: [{ id: "p1", text: "这是已保存的第一段。" }, { id: "p2", text: "这是第二段。" }] };
    s.db.run("insert into pages values(?,?,?,?,1)", "10", chapter, 0, JSON.stringify(page));
  }
  const app = createApp(s);
  const send = (method: string, path: string, body?: unknown) => app.request(path, { method,
    headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const manifest = async (version?: string) => (await (await app.request(`/api/books/10/chapters/100/audio-meta${version ? `?version=${encodeURIComponent(version)}` : ""}`)).json()) as ChapterAudioManifest;
  const generate = async (profile = s.tts.captureProfile(), chapter = "100") => {
    const segments = [];
    const voice = s.tts.parseProfileId(profile)!;
    for (const texts of s.tts.parts(voice.provider, s.source.cachedChapterPages("10", chapter).pages)) {
      segments.push({ provider: voice.provider, key: s.tts.keyIn(profile, texts), audio: await s.tts.segment(voice.provider, texts, { voice }) });
    }
    await s.library.assemble(s.books.get("10")!, chapter, segments, profile);
    return s.library.audio("10", chapter, profile)!;
  };
  return { s, dir, config, remote, requests, send, app, manifest, generate, onRequest: (fn: () => void) => { duringRequest = fn; } };
}

it("keeps default bytes and path, adds another full version, and reads either without consulting generation settings", async () => {
  const { s, dir, send, manifest, generate, requests, app } = setup();
  const original = await generate();
  const bytes = readFileSync(s.library.abs(original.file));
  expect(original.file.endsWith("第一章.mp3")).toBe(true);
  const next = { ...s.settings.get().tts, fishModel: "s3-pro-free", fishVoice: "55b8a77225e8423bbde90e0b9c1a85c3" };
  await send("PUT", "/api/settings", { tts: next });
  expect(s.books.summary(s.books.get("10")!).audioChapters).toBe(1);
  expect(await (await send("POST", "/api/books/10/generate", { chapters: ["100"] })).json()).toMatchObject({ queued: 0 });
  const alt = await generate();
  expect(alt.file).toContain(" - fish-s3-pro-free-");
  expect(alt.is_default).toBe(0);
  expect(readFileSync(s.library.abs(original.file))).toEqual(bytes);
  const before = requests.length;
  const meta = await manifest();
  expect(meta.selectedVersion).toBe(original.profile);
  expect(meta.versions).toHaveLength(2);
  expect(meta.cues.length).toBeGreaterThan(1);
  expect(meta.cues.at(-1)!.end).toBeCloseTo(original.duration!, 1);
  expect((await manifest(alt.profile)).selectedVersion).toBe(alt.profile);
  expect((await manifest("fish|missing|"))).toMatchObject({ versions: expect.any(Array), cues: [] });
  expect((await manifest("fish|missing|")).audioUrl).toBeUndefined();
  const ranged = await app.request(`/api/books/10/chapters/100/audio?version=${encodeURIComponent(alt.profile)}`, { headers: { range: "bytes=0-24" } });
  expect(ranged.status).toBe(206);
  expect((await ranged.arrayBuffer()).byteLength).toBe(25);
  expect(requests.length).toBe(before);
  await s.backup.saveAll();
  const backup = JSON.parse(readFileSync(join(dir, "library", "作者", "书", ".bili-reader", "chapters", "100.json"), "utf8")) as ChapterBackup;
  s.source.forgetChapter("10", "100");
  expect((await app.request("/api/page?book=10&chapter=100&page=0")).status).toBe(200);
  expect((await manifest()).cues.length).toBeGreaterThan(0);
  expect(backup.audio).toBeUndefined();
  expect(backup.audios?.map((a) => [a.profile, a.isDefault])).toEqual([[original.profile, true], [alt.profile, false]]);
  await send("DELETE", `/api/books/10/audio?chapter=100&version=${encodeURIComponent(alt.profile)}`);
  expect((await manifest()).versions).toHaveLength(1);
  expect(readFileSync(s.library.abs(original.file))).toEqual(bytes);
});

it("locks generation configuration at enqueue, including Gemini directions", async () => {
  const { s, onRequest, requests } = setup();
  s.settings.update({ tts: { ...s.settings.get().tts, fishModel: "s2.1-pro-free", fishVoice: "55b8a77225e8423bbde90e0b9c1a85c3" } });
  const page = s.source.cachedPage("10", "100", 0)!;
  page.paragraphs[0].text = "long text to split into multiple requests. ".repeat(80);
  s.db.run("update pages set data = ? where book_id = '10' and chapter_id = '100'", JSON.stringify(page));
  const captured = s.tts.captureProfile();
  const id = s.jobs.enqueueChapter("10", "100", "章", "manual");
  s.settings.update({ tts: { ...s.settings.get().tts, fishModel: "s3-pro-free" } });
  onRequest(() => s.settings.update({ tts: { ...s.settings.get().tts, fishVoice: "0123456789abcdef0123456789abcdef" } }));
  s.jobs.setPaused(false);
  for (let n = 0; !s.library.audio("10", "100", captured) && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
  expect(s.library.audio("10", "100", captured)?.is_default).toBe(1);
  expect(s.db.get<{ profile: string }>("select profile from jobs where id = ?", id)?.profile).toBe(captured);
  expect(requests.length).toBeGreaterThan(1);
  for (const req of requests) {
    expect(req.body).toMatchObject({ reference_id: "55b8a77225e8423bbde90e0b9c1a85c3" });
    expect(req.model).toBe("s2.1-pro-free");
  }
  s.jobs.setPaused(true);
  s.settings.update({ tts: { ...s.settings.get().tts, provider: "gemini", geminiStyle: "轻声朗读" } });
  const snapshot = s.tts.captureProfile();
  s.settings.update({ tts: { ...s.settings.get().tts, geminiStyle: "另一种风格" } });
  expect(s.tts.parseProfileId(snapshot)?.style).toBe("轻声朗读");
});

it("keeps saved MP3 bytes during the first idle compaction, including files at an old catalog path", async () => {
  const { s, generate } = setup();
  const original = await generate();
  await s.tts.release(original.file, true);
  const file = s.library.abs(original.file);
  const bytes = readFileSync(file);
  const book = s.books.get("10")!;
  const catalog = JSON.parse(book.catalog!) as { volumes: { chapters: { title: string }[] }[] };
  catalog.volumes[0].chapters[0].title = "目录更新后的章名";
  s.db.run("update books set catalog = ? where id = '10'", JSON.stringify(catalog));
  expect(await s.jobs.compact()).toBe(0);
  expect(s.library.audio("10", "100")?.file).toBe(original.file);
  expect(readFileSync(file)).toEqual(bytes);

  // A saved file may have tags absent from its independent segment copies.
  // Deduplicating those copies must not replace the complete resource either.
  s.db.run("update books set catalog = ? where id = '10'", book.catalog);
  const tagged = Buffer.concat([bytes, Buffer.from("legacy audio metadata")]);
  writeFileSync(file, tagged);
  s.db.run("update chapter_audio set bytes = ?, updated_at = updated_at + 1 where book_id = '10' and chapter_id = '100'", tagged.length);
  expect(await s.jobs.compact()).toBe(0);
  expect(readFileSync(file)).toEqual(tagged);
});

it("ordinary fills stay missing-only across configuration changes and only explicit requests add a version", async () => {
  const { s, send, requests, generate } = setup();
  const original = s.tts.captureProfile();
  await send("POST", "/api/books/10/generate", { chapters: ["100"] });
  s.settings.update({ tts: { ...s.settings.get().tts, fishModel: "s3-pro-free" } });
  await send("POST", "/api/books/10/generate", { chapters: ["100"] });
  const changed = s.tts.captureProfile();
  s.jobs.setPaused(false);
  for (let n = 0; s.jobs.overview().counts.queued + s.jobs.overview().counts.running && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
  expect(requests.map((r) => r.model)).toEqual(["s2.1-pro-free"]);
  expect(s.library.versions("10", "100").map((v) => v.id)).toEqual([original]);

  await send("POST", "/api/books/10/generate", { chapters: ["100"], mode: "current" });
  for (let n = 0; !s.library.audio("10", "100", changed) && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
  expect(s.library.versions("10", "100")).toHaveLength(2);
  expect(requests.map((r) => r.model)).toEqual(["s2.1-pro-free", "s3-pro-free"]);

  // A complete resource arriving after enqueue also makes an ordinary fill a no-op.
  s.jobs.setPaused(true);
  await send("POST", "/api/books/10/generate", { chapters: ["101"] });
  await generate(original, "101");
  const before = requests.length;
  s.jobs.setPaused(false);
  for (let n = 0; s.jobs.overview().counts.queued + s.jobs.overview().counts.running && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
  expect(requests).toHaveLength(before);
  expect(s.library.versions("10", "101").map((v) => v.id)).toEqual([original]);
});

it("upgrades a v6 queued default export without treating its saved generator as a selected version", async () => {
  const { s, generate, config } = setup();
  const first = await generate();
  const second = await generate(first.profile, "101");
  s.settings.update({ tts: { ...s.settings.get().tts, fishModel: "s3-pro-free" } });
  // v6 wrote the generator into every job, even default exports that ignored it.
  const id = s.jobs.enqueueExport("10", 0, "旧默认导出", s.tts.captureProfile());
  await s.backup.idle();
  s.jobs.stop();
  opened.splice(opened.indexOf(s), 1);
  s.db.close();
  const raw = new DatabaseSync(join(config.dataDir, "library.db"));
  raw.exec(`drop index chapter_audio_default;
    alter table chapter_audio rename to chapter_audio_v7;
    create table chapter_audio as select book_id, chapter_id, profile, file, bytes, duration, updated_at from chapter_audio_v7;
    drop table chapter_audio_v7;
    create table jobs_v6 as select id, kind, book_id, target, title, profile, reason, priority, status, progress, message, error,
      attempts, not_before, created_at, updated_at, partial from jobs;
    drop table jobs; alter table jobs_v6 rename to jobs;
    pragma user_version = 6;`);
  raw.close();
  const restored = createServices(config, "test", { fetch: async () => { throw new Error("offline"); } });
  opened.push(restored);
  const exported = vi.spyOn(restored.ffmpeg, "m4b");
  restored.jobs.setPaused(false);
  for (let n = 0; restored.jobs.overview().counts.queued + restored.jobs.overview().counts.running && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
  expect(restored.db.get<{ status: string; error: string }>("select status, error from jobs where id = ?", id)).toMatchObject({ status: "done", error: null });
  expect(exported.mock.calls[0][0]).toEqual([restored.library.abs(first.file), restored.library.abs(second.file)]);
});

it("never fetches missing resources or queues generation from reader reads or reading preferences", async () => {
  const { s, send, app, requests, remote } = setup();
  const original = s.settings.get().tts;
  await send("PUT", "/api/kv/biliReader.settings", { value: JSON.stringify({ fontSize: 24, libraryVersion: "chosen", ttsEngine: "gemini", fishModel: "changed" }) });
  await send("PUT", "/api/kv/biliReader.progress", { value: JSON.stringify({ "10": { chapterId: "100", pageIndex: 0, paragraphIndex: 0, updatedAt: 1 }, "99": { chapterId: "999", updatedAt: 1 } }) });
  for (const path of ["/api/page?book=10&chapter=999&page=0", "/api/catalog/99", "/api/img?url=https%3A%2F%2Fimg3.readpai.com%2Fmissing.jpg", "/api/books/10/volumes/0/cover"]) {
    expect((await app.request(path)).status).toBe(404);
  }
  expect((await send("POST", "/api/segments/fish", { texts: ["new speech"] })).status).toBe(404);
  expect(s.jobs.overview().jobs).toHaveLength(0);
  expect(s.settings.get().tts).toEqual(original);
  expect(s.db.getJson("biliReader.settings")).toEqual({ fontSize: 24, libraryVersion: "chosen" });
  expect(s.books.get("99")).toBeUndefined();
  expect(remote).toEqual([]);
  expect(requests).toEqual([]);
});

it("restores both versions and generation settings from the library, then relayout and rescan keep versions apart", async () => {
  const { s, config, generate } = setup();
  const original = await generate();
  s.settings.update({ tts: { ...s.settings.get().tts, fishModel: "s3-pro-free" } });
  const alt = await generate();
  await s.backup.saveAll();
  const s2 = createServices({ ...config, dataDir: join(config.dataDir, "restored") }, "test", { fetch: async () => { throw new Error("offline"); } });
  opened.push(s2);
  s2.jobs.setPaused(true);
  expect(s2.library.versions("10", "100")).toHaveLength(2);
  expect(s2.library.audio("10", "100")?.profile).toBe(original.profile);
  expect(s2.settings.get().tts.fishModel).toBe("s3-pro-free");
  await s2.backup.idle();
  s2.settings.update({ storageTemplate: "{chapterNo}-{chapter}" });
  expect((await s2.library.relayout("10")).moved).toBe(2);
  expect(s2.library.audio("10", "100")!.file).toMatch(/001-第一章.mp3$/);
  expect(s2.library.audio("10", "100", alt.profile)!.file).toContain(" - fish-s3-pro-free");
  expect(await s2.library.rescan()).toMatchObject({ missing: 0 });
});

it("uses a selected version for export, and refuses to mix in another version for missing chapters", async () => {
  const { s, generate } = setup();
  const default1 = await generate();
  await generate(default1.profile, "101");
  s.settings.update({ tts: { ...s.settings.get().tts, fishModel: "s3-pro-free" } });
  const alt = await generate();
  const exported = vi.spyOn(s.ffmpeg, "m4b");
  const defaultId = s.jobs.enqueueExport("10", 0, "默认导出");
  const id = s.jobs.enqueueExport("10", 0, "导出", alt.profile);
  s.jobs.setPaused(false);
  for (let n = 0; s.db.get<{ status: string }>("select status from jobs where id = ?", id)?.status !== "failed" && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
  expect(s.db.get<{ error: string }>("select error from jobs where id = ?", id)?.error).toContain("1 章没有语音");
  expect(s.db.get<{ status: string }>("select status from jobs where id = ?", defaultId)?.status).toBe("done");
  expect(exported.mock.calls[0][0]).toEqual([s.library.abs(default1.file), s.library.abs(s.library.audio("10", "101")!.file)]);
  expect(s.library.exportFile("10", 0)).not.toBe(s.library.exportFile("10", 0, alt.profile));
});

it("retains old single-version metadata and seeds generation once from the saved production voice", async () => {
  const { s, config, dir, generate } = setup();
  const original = await generate();
  await s.backup.saveAll();
  const file = join(dir, "library", "作者", "书", ".bili-reader", "chapters", "100.json");
  const backup = JSON.parse(readFileSync(file, "utf8")) as ChapterBackup;
  const audio = backup.audios![0];
  const { isDefault: _oldFormatHasNoDefault, ...legacyAudio } = audio;
  expect(_oldFormatHasNoDefault).toBe(true);
  const { audios: _audios, ...legacyChapter } = backup;
  expect(_audios).toHaveLength(1);
  writeFileSync(file, JSON.stringify({ ...legacyChapter, audio: legacyAudio }));
  const freshDir = join(dir, "legacy-data");
  mkdirSync(freshDir, { recursive: true });
  const { Db } = await import("../../app/server/db");
  const db = new Db(join(freshDir, "library.db"));
  db.setJson("biliReader.settings", { ttsEngine: "fish", fishModel: "s2.1-pro-free", fishVoice: "55b8a77225e8423bbde90e0b9c1a85c3", fontSize: 23 });
  db.close();
  // Remove only this test fixture's new system settings to exercise legacy restore.
  writeFileSync(join(dir, "library", ".bili-reader", "settings.json"), JSON.stringify({ format: 1, values: {} }));
  const restored = createServices({ ...config, dataDir: freshDir }, "test", { fetch: async () => { throw new Error("offline"); } });
  opened.push(restored);
  restored.jobs.setPaused(true);
  expect(restored.library.audio("10", "100")?.profile).toBe(original.profile);
  expect(restored.settings.get().tts).toMatchObject({ provider: "fish", fishModel: "s2.1-pro-free", fishVoice: "55b8a77225e8423bbde90e0b9c1a85c3" });
  const snapshot = restored.settings.get().tts;
  restored.db.setJson("biliReader.settings", { ttsEngine: "gemini", fishModel: "changed" });
  expect(restored.settings.get().tts).toEqual(snapshot);
  const settings = restored.settings.view() satisfies ServerSettings;
  expect(settings.keys.fish).toBe(true);
});
