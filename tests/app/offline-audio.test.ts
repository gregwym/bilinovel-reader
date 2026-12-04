// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { removeSaved, saveChapter } from "../../app/web/offline";

afterEach(() => vi.unstubAllGlobals());

it("serves the saved version and byte range offline and removes both the file and its manifests", async () => {
  const entries = new Map<string, Response>();
  const origin = "https://library.test";
  const key = (input: string | Request) => new URL(typeof input === "string" ? input : input.url, origin).href;
  const cache = {
    put: async (path: string, res: Response) => entries.set(key(path), res.clone()),
    match: async (path: string | Request) => entries.get(key(path))?.clone(),
    keys: async () => Array.from(entries.keys(), u => new Request(u)),
    delete: async (path: string | Request) => entries.delete(key(path)),
  };
  const caches = { open: async () => cache, delete: async () => entries.clear() };
  vi.stubGlobal("caches", caches);
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => local.get(k), setItem: (k: string, v: string) => local.set(k, v) });
  const base = "/api/books/1/chapters/2";
  const audioUrl = base + "/audio?version=b&v=100";
  const versions = ["a", "b"].map(v => ({ id: v, label: v, bytes: 6, isDefault: v === "a" }));
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.startsWith("/api/page?")) return Response.json({ paragraphs: [], nextType: "end" });
    if (path === audioUrl) return new Response("abcdef", { headers: { "Content-Type": "audio/mpeg" } });
    const version = path === base + "/audio-meta?version=b" ? "b" : "a";
    return Response.json({ chapterId: "2", versions, selectedVersion: version, audioUrl: base + `/audio?version=${version}&v=100`, cues: [], silent: false });
  });

  const saved = await saveChapter("1", "2", false, undefined, "b");
  expect(saved.recordings).toEqual({ b: 6 });
  let handler: ((event: { request: Request; respondWith(p: Promise<Response>): void }) => void) | undefined;
  const self = { setTimeout, addEventListener(name: string, fn: typeof handler) { if (name === "fetch") handler = fn; } };
  runInNewContext(readFileSync(new URL("../../app/web/public/sw.js", import.meta.url), "utf8"), {
    self, caches, location: { origin }, URL, Response, fetch: async () => { throw new Error("Offline"); },
  });
  const offline = (path: string, range?: string) => new Promise<Response>(resolve => handler!({
    request: new Request(origin + path, { headers: range ? { Range: range } : {} }), respondWith: resolve,
  }));
  const manifest = await (await offline(base + "/audio-meta?version=b")).json();
  expect(manifest.audioUrl).toBe(audioUrl);
  const probe = await offline(manifest.audioUrl, "bytes=0-1");
  expect([probe.status, probe.headers.get("content-range"), await probe.text()]).toEqual([206, "bytes 0-1/6", "ab"]);
  expect(await (await offline(base + "/audio?version=b", "bytes=-2")).text()).toBe("ef");
  expect((await offline(base + "/audio?version=a")).type).toBe("error");
  await removeSaved("1", ["2"]);
  expect(entries.size).toBe(0);
});
