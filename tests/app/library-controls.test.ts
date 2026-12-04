// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { bookPage } from "../../app/web/pages/book";
import { settingsPage } from "../../app/web/pages/settings";
import type { BookDetail, GenerationSettings } from "../../app/shared/api";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

const button = (el: ParentNode, text: string) =>
  [...el.querySelectorAll("button")].find(b => b.textContent === text)!;

it("saves both providers' draft values to system settings without reading or writing reader preferences", async () => {
  const tts: GenerationSettings = { provider: "fish", fishModel: "s2.1-pro-free", fishVoice: "",
    geminiVoice: "Kore", geminiModel: "gemini-2.5-flash-preview-tts", geminiStyle: "平静" };
  const paths: string[] = [];
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    paths.push(path);
    if (init.method === "PUT") writes.push(JSON.parse(String(init.body)));
    if (path === "https://docs.fish.audio/api-reference/openapi.json") return Response.json({ paths: {
      "/v1/tts": { post: { parameters: [{ in: "header", name: "model", schema: { enum: ["s2.1-pro-free", "drama-3"] } }] } },
    } });
    if (path === "/api/settings") return Response.json({ tts, keys: { fish: true, gemini: true }, storageTemplate: "{chapter}" });
    if (path === "/api/site/diagnostics") return Response.json({ failures: [] });
    if (path.startsWith("/api/voices")) return Response.json([]);
    return Response.json({});
  });
  const { el } = settingsPage();
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector('select[name=fishModel] option[value="drama-3"]')).toBeTruthy());
  el.querySelector<HTMLSelectElement>("select[name=fishModel]")!.value = "drama-3";
  button(el, "Gemini").click();
  el.querySelector<HTMLTextAreaElement>("textarea[name=geminiStyle]")!.value = "轻声";
  button(el, "保存生成设置").click();
  await vi.waitFor(() => expect(writes).toEqual([{ tts: { ...tts, provider: "gemini", fishModel: "drama-3", geminiStyle: "轻声" } }]));
  expect(paths.some(p => p.includes("/kv/"))).toBe(false);
});

it("uses the selected chapter or volume version for preview, download, removal and export", async () => {
  const versions = ["a", "b"].map(id => ({ id, label: "版本" + id, isDefault: id === "a", bytes: 9 }));
  const book: BookDetail = { id: "10", title: "样本", author: "作者", intro: "", sourceUrl: "", hasCover: false,
    addedAt: 1, chapters: 1, audioChapters: 1, activeJobs: 0, follow: false, ahead: 1, audioBytes: 18, textChapters: 1, textBytes: 1,
    volumes: [{ title: "卷", chapters: [{ chapterId: "20", title: "章", audio: "done", text: "done", versions }] }] };
  const requests: { method?: string; path: string; body?: unknown }[] = [];
  vi.stubGlobal("confirm", () => true);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    requests.push({ method: init.method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (path.endsWith("/voices")) return Response.json({ voices: [], chapters: [] });
    if (path.endsWith("/generate")) return Response.json({ queued: 1, incomplete: [] });
    if (init.method === "GET") return Response.json(book);
    return Response.json({ ok: true, job: 2 });
  });
  const page = bookPage({ id: "10" }, () => undefined);
  document.body.append(page.el);
  const row = () => page.el.querySelector<HTMLElement>(".chapter-row")!;
  const more = () => row().querySelector<HTMLButtonElement>('[aria-label="更多"]')!.click();
  const action = (name: string, hint?: string) =>
    [...document.querySelectorAll<HTMLButtonElement | HTMLAnchorElement>('.menu [role="menuitem"]')]
      .find(b => b.firstElementChild?.textContent === name && (!hint || b.textContent?.includes(hint)))!;
  try {
    await vi.waitFor(() => expect(row()).toBeTruthy());
    row().querySelector<HTMLButtonElement>('[title="播放"]')!.click();
    action("版本b").click();
    expect(document.querySelector("audio")?.getAttribute("src")).toBe("/api/books/10/chapters/20/audio?version=b");
    more();
    expect(action("下载语音（MP3）", "版本b").getAttribute("href")).toBe("/api/books/10/chapters/20/audio?download&version=b");
    action("删除本章音频", "版本b").click();
    await vi.waitFor(() => expect(requests).toContainEqual(expect.objectContaining({ method: "DELETE", path: "/api/books/10/audio?chapter=20&version=b" })));
    more();
    action("用当前设置生成另一版").click();
    await vi.waitFor(() => expect(requests).toContainEqual({ method: "POST", path: "/api/books/10/generate", body: { chapters: ["20"], mode: "current" } }));
    const picker = page.el.querySelector<HTMLSelectElement>('[aria-label="整卷下载版本"]')!;
    picker.value = "b";
    picker.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(requests).toContainEqual(expect.objectContaining({ path: "/api/books/10?version=b" })));
    await vi.waitFor(() => expect(button(page.el.querySelector(".tools")!, "下载").disabled).toBe(false));
    button(page.el.querySelector(".tools")!, "下载").click();
    action("语音（M4B）").click();
    await vi.waitFor(() => expect(requests).toContainEqual(expect.objectContaining({ method: "POST", path: "/api/books/10/volumes/0/export?version=b" })));
    expect(requests.some(r => r.path.includes("/kv/") || r.path === "/api/settings")).toBe(false);
  } finally {
    page.dispose?.();
  }
});
