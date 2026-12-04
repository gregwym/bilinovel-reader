import type { PageContent } from "../../src/adapters/types";
import type { ChapterAudioManifest } from "../shared/api";
import { formatBytes, toast } from "./ui";

/**
 * Chapters saved on this device for reading and listening without the
 * server: their pages, illustrations and complete chapter recordings go
 * into a cache that the service worker (public/sw.js) answers from when the
 * server can't be reached. The reader asks for the same URLs either way.
 */

/** Cache of saved content; the name is shared with public/sw.js. */
const CACHE = "offline-v1";
const INDEX_KEY = "offline.index";
/** A chapter has a few pages; more means the site's page links loop. */
const MAX_PAGES = 60;

export interface SavedChapter {
  bytes: number;
  /** Profile IDs of full recordings saved on this device. Old entries contain text only. */
  recordings?: Record<string, number>;
  at: number;
}

type Index = Record<string, Record<string, SavedChapter>>;

export const offlineSupported = typeof caches !== "undefined";

function readIndex(): Index {
  try {
    return (JSON.parse(localStorage.getItem(INDEX_KEY) ?? "{}") as Index) ?? {};
  } catch {
    return {};
  }
}

function writeIndex(index: Index): void {
  try {
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    // Private mode: saved content works, it just isn't listed.
  }
}

/** Chapters of a book saved on this device. */
export function savedChapters(bookId: string): Record<string, SavedChapter> {
  return readIndex()[bookId] ?? {};
}

/** Every saved chapter, by book. */
export function savedBooks(): Index {
  return readIndex();
}

/** Fetches `path` and keeps the response; returns its size. */
async function keep(cache: Cache, path: string): Promise<{ res: Response; bytes: number }> {
  const res = await fetch(path, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = Number(res.headers.get("Content-Length")) || (await res.clone().blob()).size;
  await cache.put(path, res.clone());
  return { res, bytes };
}

/** What the reader needs besides chapters: app info, the catalog, the book and the shelf (for the pages around it). */
async function saveBook(cache: Cache, bookId: string): Promise<void> {
  await Promise.all(
    ["/api/info", "/api/books", `/api/books/${bookId}`, `/api/catalog/${bookId}`, `/api/books/${bookId}/cover`].map((p) =>
      keep(cache, p).catch(() => undefined),
    ),
  );
}

/** Saves library text, illustrations and the selected complete chapter file. */
export async function saveChapter(
  bookId: string,
  chapterId: string,
  withBook = true,
  step: (fraction: number) => void = () => undefined,
  version?: string,
): Promise<SavedChapter> {
  const cache = await caches.open(CACHE);
  void navigator.storage?.persist?.().catch(() => false);
  if (withBook) await saveBook(cache, bookId);
  let bytes = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { res, bytes: n } = await keep(cache, `/api/page?book=${bookId}&chapter=${chapterId}&page=${page}`);
    bytes += n;
    const data = (await res.json()) as PageContent;
    for (const p of data.paragraphs) {
      // The same URL as the reader's <img> (reader.ts).
      if (p.imageUrl) bytes += (await keep(cache, `/api/img?url=${encodeURIComponent(p.imageUrl)}`).catch(() => ({ bytes: 0 }))).bytes;
    }
    if (data.nextType !== "same-chapter-page") break;
    // Pages are the first part of the work; how many there are is known only at the last.
    step(Math.min(0.4, 0.15 * (page + 1)));
  }
  step(0.4);
  const base = `/api/books/${bookId}/chapters/${chapterId}/audio-meta`;
  const query = version ? `?version=${encodeURIComponent(version)}` : "";
  const res = await fetch(base + query, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const manifest: ChapterAudioManifest = await res.clone().json();
  if (version && !manifest.audioUrl && !manifest.silent) throw new Error("本章缺少所选音频版本");
  const prior = savedChapters(bookId)[chapterId];
  let recordingBytes = 0;
  if (manifest.audioUrl && manifest.selectedVersion) {
    const audio = await fetch(manifest.audioUrl, { credentials: "same-origin" });
    if (!audio.ok) throw new Error(`HTTP ${audio.status}`);
    recordingBytes = Number(audio.headers.get("Content-Length")) || manifest.versions.find(v => v.id === manifest.selectedVersion)?.bytes || 0;
    await cache.put(manifest.audioUrl, audio);
    const explicit = `${base}?version=${encodeURIComponent(manifest.selectedVersion)}`;
    const oldManifest: ChapterAudioManifest | undefined = await (await cache.match(explicit))?.json();
    await cache.put(explicit, res.clone());
    if (oldManifest?.audioUrl && oldManifest.audioUrl !== manifest.audioUrl) await cache.delete(oldManifest.audioUrl);
  }
  if (!version || manifest.versions.some(v => v.isDefault && v.id === version)) {
    await cache.put(base, res.clone());
  } else if (!(await cache.match(base))) {
    // The reader opens the chapter in default mode first, even if only another version was saved.
    await keep(cache, base);
  }
  // Update the picker in earlier saved manifests without replacing the audio file each one references.
  const other = [base, ...Object.keys(prior?.recordings ?? {}).map(id => `${base}?version=${encodeURIComponent(id)}`)];
  for (const key of other) {
    const cached: ChapterAudioManifest | undefined = await (await cache.match(key))?.json();
    if (cached) await cache.put(key, new Response(JSON.stringify({ ...cached, versions: manifest.versions }), { headers: { "Content-Type": "application/json" } }));
  }
  const index = readIndex();
  const recordings = { ...index[bookId]?.[chapterId]?.recordings };
  if (manifest.selectedVersion && recordingBytes) recordings[manifest.selectedVersion] = recordingBytes;
  bytes += Object.values(recordings).reduce((sum, n) => sum + n, 0);
  const saved: SavedChapter = { bytes, recordings, at: Date.now() };
  index[bookId] = { ...index[bookId], [chapterId]: saved };
  writeIndex(index);
  return saved;
}

/** Saving a list of chapters on this device, shown on the book and jobs pages. */
export interface SaveTask {
  id: number;
  bookId: string;
  bookTitle: string;
  version?: string;
  chapters: { id: string; title: string }[];
  status: "queued" | "running" | "done" | "cancelled";
  /** Chapters finished (saved or failed). */
  done: number;
  failed: number;
  bytes: number;
  /** Chapter being saved and how far (0–1). */
  current?: string;
  fraction: number;
  updatedAt: number;
}

const tasks: SaveTask[] = [];
const listeners = new Set<() => void>();
let nextId = 1;
let running = false;

/** Tasks, newest first: the ones queued or running, and the last few finished. */
export function saveTasks(): readonly SaveTask[] {
  return tasks;
}

/** Calls `fn` on every change of the tasks; returns the unsubscribe. */
export function onSaveChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const changed = () => listeners.forEach((fn) => fn());

/** Whether a chapter waits to be saved or is being saved (`fraction` 0–1). */
export function savingState(bookId: string, chapterId: string): { queued: true } | { fraction: number } | undefined {
  for (const t of tasks) {
    if (t.bookId !== bookId || (t.status !== "queued" && t.status !== "running")) continue;
    if (t.current === chapterId) return { fraction: t.fraction };
    const i = t.chapters.findIndex((c) => c.id === chapterId);
    if (i >= t.done) return { queued: true };
  }
  return undefined;
}

/** Queues chapters to save; they are saved one after another, also while other pages are open. */
export function queueSave(bookId: string, bookTitle: string, chapters: { id: string; title: string }[], version?: string): SaveTask {
  const task: SaveTask = {
    id: nextId++,
    bookId,
    bookTitle,
    version,
    chapters,
    status: "queued",
    done: 0,
    failed: 0,
    bytes: 0,
    fraction: 0,
    updatedAt: Date.now(),
  };
  tasks.unshift(task);
  // The last few finished ones stay listed.
  const finished = tasks.filter((t) => t.status === "done" || t.status === "cancelled");
  for (const old of finished.slice(5)) tasks.splice(tasks.indexOf(old), 1);
  changed();
  void run();
  return task;
}

export function cancelSave(id: number): void {
  const task = tasks.find((t) => t.id === id);
  if (!task || task.status === "done" || task.status === "cancelled") return;
  task.status = "cancelled";
  task.current = undefined;
  task.updatedAt = Date.now();
  changed();
}

async function run(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (let task = next(); task; task = next()) {
      task.status = "running";
      changed();
      const cache = await caches.open(CACHE);
      await saveBook(cache, task.bookId);
      for (const ch of task.chapters.slice(task.done)) {
        // cancelSave() changes it meanwhile.
        if ((task.status as SaveTask["status"]) === "cancelled") break;
        task.current = ch.id;
        task.fraction = 0;
        changed();
        try {
          const saved = await saveChapter(task.bookId, ch.id, false, (f) => {
            task.fraction = f;
            changed();
          }, task.version);
          task.bytes += saved.bytes;
        } catch {
          task.failed++;
        }
        task.done++;
        task.updatedAt = Date.now();
      }
      task.current = undefined;
      if ((task.status as SaveTask["status"]) === "running") {
        task.status = "done";
        const failed = task.failed ? `，${task.failed} 章失败` : "";
        toast(`《${task.bookTitle}》已保存到本机 ${task.done - task.failed} 章（${formatBytes(task.bytes)}）${failed}`);
      }
      changed();
    }
  } finally {
    running = false;
  }
}

function next(): SaveTask | undefined {
  return [...tasks].reverse().find((t) => t.status === "queued");
}

/** Removes saved chapters (all of a book's without `chapterIds`, or everything without `bookId`). */
export async function removeSaved(bookId?: string, chapterIds?: string[]): Promise<void> {
  const index = readIndex();
  if (!bookId) {
    await caches.delete(CACHE);
    writeIndex({});
    return;
  }
  const ids = new Set(chapterIds ?? Object.keys(index[bookId] ?? {}));
  const book = Object.fromEntries(Object.entries(index[bookId] ?? {}).filter(([id]) => !ids.has(id)));
  if (Object.keys(book).length) index[bookId] = book;
  else delete index[bookId];
  writeIndex(index);
  const cache = await caches.open(CACHE);
  for (const req of await cache.keys()) {
    const url = new URL(req.url);
    const page = url.pathname === "/api/page" && url.searchParams.get("book") === bookId && ids.has(url.searchParams.get("chapter") ?? "");
    const chapter = /^\/api\/books\/(\d+)\/chapters\/(\d+)\//.exec(url.pathname);
    if (page || (chapter?.[1] === bookId && ids.has(chapter[2]))) await cache.delete(req);
  }
  // Images may also be referenced by other chapters.
  await prune(cache, index);
}

/** Deletes images unreferenced by the remaining saved pages. */
async function prune(cache: Cache, index: Index): Promise<void> {
  const used = new Set<string>();
  const keys = await cache.keys();
  for (const req of keys) {
    const url = new URL(req.url);
    if (url.pathname !== "/api/page") continue;
    const data = (await (await cache.match(req))?.json().catch(() => undefined)) as PageContent | undefined;
    for (const p of data?.paragraphs ?? []) if (p.imageUrl) used.add(`/api/img?url=${encodeURIComponent(p.imageUrl)}`);
  }
  const books = new Set(Object.keys(index));
  for (const req of keys) {
    const url = new URL(req.url);
    const path = url.pathname + url.search;
    if (url.pathname === "/api/img" && !used.has(path)) await cache.delete(req);
    const book = /^\/api\/(?:books|catalog)\/(\d+)/.exec(url.pathname)?.[1];
    if (book && !books.has(book)) await cache.delete(req);
  }
  if (!books.size) await caches.delete(CACHE);

}

/** Space used by this site on the device (all caches and storage), when the browser tells. */
export async function usage(): Promise<number | undefined> {
  return (await navigator.storage?.estimate?.().catch(() => undefined))?.usage;
}
