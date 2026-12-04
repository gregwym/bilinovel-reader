// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { fishVoiceId, listFishModels } from "../../app/web/fish";
import { api } from "../../app/web/api";
import { settingsPage } from "../../app/web/pages/settings";
import type { GenerationSettings, ServerSettingsUpdate } from "../../app/shared/api";

const SPEC = "https://docs.fish.audio/api-reference/openapi.json";
const ID = "55b8a77225e8423bbde90e0b9c1a85c3";
const spec = (models: unknown[] = ["s3-pro-free", "s3-pro"]) => ({ paths: {
  "/model": { get: { parameters: [{ name: "model", schema: { enum: ["a-voice"] } }] } },
  "/v1/tts": { post: { parameters: [
    { in: "query", name: "model", schema: { enum: ["not-a-header"] } },
    { in: "header", name: "model", schema: { enum: models } },
  ] } },
} });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  document.body.replaceChildren();
});

it("loads only the public TTS header enum, without credentials or application data", async () => {
  const request = vi.fn().mockResolvedValue(Response.json(spec(["s3-pro-free", "s3-pro-free", 3, null, "", "bad_model", " spaced ", "s4-future"])));
  vi.stubGlobal("fetch", request);
  expect(await listFishModels()).toEqual(["s3-pro-free", "s4-future"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(SPEC, {
    credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal: expect.any(AbortSignal),
  });
});

it.each([
  () => new Response("unavailable", { status: 503 }),
  () => new Response("invalid JSON"),
  () => Response.json({ paths: { "/model": spec().paths["/model"] } }),
  () => Response.json(spec([])),
])("rejects unavailable or malformed model lists", async response => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response()));
  await expect(listFishModels()).rejects.toThrow();
});

it("aborts a stalled public request after ten seconds", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", (_: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  }));
  const failure = expect(listFishModels()).rejects.toThrow("aborted");
  await vi.advanceTimersByTimeAsync(10_000);
  await failure;
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["", ""], ["  ", ""], [ID, ID], [` ${ID.toUpperCase()} `, ID],
  [`https://fish.audio/m/${ID}/`, ID],
  [`https://fish.audio/zh-CN/m/${ID}?share=1#voice`, ID],
  [`https://www.fish.audio/en/m/${ID}`, ID],
  [`https://fish.audio.example/m/${ID}`, null],
  [`https://example.com/m/${ID}`, null],
  [`https://fish.audio/other/${ID}`, null],
  [`http://fish.audio/m/${ID}`, null],
  [`x${ID}`, null], ["invalid", null],
])("extracts the voice ID locally from %s", (input, expected) => {
  expect(fishVoiceId(input)).toBe(expected);
});

async function openSettings({
  official = async () => Response.json(spec()), detail = () => Response.json({ name: "青禾" }),
}: { official?: () => Promise<Response>; detail?: (id: string) => Response | Promise<Response> } = {}) {
  let tts: GenerationSettings = { provider: "fish", fishModel: "s2.1-pro-free", fishVoice: ID,
    geminiVoice: "Kore", geminiModel: "gemini-2.5-flash-preview-tts", geminiStyle: "平静" };
  const requests: string[] = [];
  const writes: ServerSettingsUpdate[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    requests.push(path);
    if (path === SPEC) return official();
    if (path === "/api/settings") {
      if (init.method === "PUT") {
        const patch: ServerSettingsUpdate = JSON.parse(String(init.body));
        writes.push(patch);
        tts = { ...tts, ...patch.tts };
      }
      return Response.json({ tts, keys: { fish: true, gemini: true }, storageTemplate: "{chapter}" });
    }
    if (path === "/api/site/diagnostics") return Response.json({ failures: [] });
    if (path.startsWith("/api/voices/fish/")) return detail(path.slice("/api/voices/fish/".length));
    if (path.startsWith("/api/voices/")) return Response.json([]);
    return Response.json({});
  });
  const { el } = settingsPage();
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector("input[name=fishVoice]")).toBeTruthy());
  const button = (text: string) => [...el.querySelectorAll("button")].find(b => b.textContent === text)!;
  const model = () => el.querySelector<HTMLSelectElement>("[name=fishModel]")!;
  const voice = () => el.querySelector<HTMLInputElement>("[name=fishVoice]")!;
  return { el, button, model, voice, requests, writes };
}

it("keeps the saved model while adding new official choices, saves a link as its ID and reads it back", async () => {
  const page = await openSettings();
  await vi.waitFor(() => expect([...page.model().options].map(o => o.value)).toEqual(["s2.1-pro-free", "s3-pro-free", "s3-pro"]));
  expect(page.model().value).toBe("s2.1-pro-free");
  expect(page.voice().value).toBe(ID);
  expect(page.el.querySelector('a[href="https://fish.audio/"]')?.textContent).toBe("Fish Audio");
  page.model().value = "s3-pro-free";
  page.voice().value = `https://fish.audio/zh-CN/m/${ID.toUpperCase()}/`;
  page.button("保存生成设置").click();
  await vi.waitFor(() => expect(page.writes[0]?.tts).toMatchObject({ fishModel: "s3-pro-free", fishVoice: ID }));
  await vi.waitFor(() => expect(page.voice().value).toBe(ID));
  expect(page.model().value).toBe("s3-pro-free");
  expect(page.requests.filter(p => p.includes("/voices/fish") || p.includes("/kv/"))).toEqual([`/api/voices/fish/${ID}`]);
  expect(page.requests.filter(p => p.startsWith("https:")).every(p => p === SPEC)).toBe(true);
});

it.each(["offline", "redirect rejected"])("keeps the current model editable when loading fails: %s", async reason => {
  let rejectRequest: (reason: Error) => void = () => undefined;
  const pending = new Promise<Response>((_resolve, reject) => { rejectRequest = reject; });
  const page = await openSettings({ official: () => pending });
  expect(page.model().value).toBe("s2.1-pro-free");
  expect(page.el.textContent).toContain("正在加载官方模型列表");
  rejectRequest(new Error(reason));
  await vi.waitFor(() => expect(page.el.textContent).toContain("官方模型列表加载失败，已保留当前模型"));
  page.button("保存生成设置").click();
  await vi.waitFor(() => expect(page.writes[0]?.tts?.fishModel).toBe("s2.1-pro-free"));
});

it("blocks invalid voice input without writing or discarding the draft, then allows a corrected default voice", async () => {
  const page = await openSettings();
  page.voice().value = "not-a-voice";
  page.voice().dispatchEvent(new Event("input"));
  page.button("保存生成设置").click();
  page.button("Gemini").click();
  expect(page.writes).toEqual([]);
  expect(page.voice().validationMessage).toContain("32 位");
  expect(page.model()).toBeTruthy();
  await vi.waitFor(() => expect(page.button("保存生成设置").disabled).toBe(false));
  page.voice().value = "";
  page.voice().dispatchEvent(new Event("input"));
  expect(page.el.textContent).toContain("模型默认声音");
  expect(page.requests.filter(p => p.includes("/voices/fish"))).toEqual([`/api/voices/fish/${ID}`]);
  page.button("保存生成设置").click();
  await vi.waitFor(() => expect(page.writes[0]?.tts?.fishVoice).toBe(""));
});

it("shows the saved voice name next to its ID and immediately reuses it when reopening settings", async () => {
  const page = await openSettings();
  await vi.waitFor(() => expect(page.voice().closest(".field")?.textContent).toContain("青禾"));
  const reopened = settingsPage().el;
  expect(reopened.querySelector("[name=fishVoice]")?.closest(".field")?.textContent).toContain("青禾");
  expect(page.requests.filter(p => p.includes("/voices/fish"))).toEqual([`/api/voices/fish/${ID}`]);
});

it("shows the pasted voice and ignores a late lookup for the previous ID", async () => {
  const nextId = "abcd".repeat(8);
  let finishFirst!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { finishFirst = resolve; });
  const page = await openSettings({ detail: id => id === ID ? first : Response.json({ name: "铃音" }) });
  const link = `https://fish.audio/m/${nextId.toUpperCase()}/`;
  page.voice().value = link;
  page.voice().dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(page.voice().closest(".field")?.textContent).toContain("铃音"));
  finishFirst(Response.json({ name: "青禾" }));
  await vi.waitFor(() => expect(api.cached(`/api/voices/fish/${ID}`)).toEqual({ name: "青禾" }));
  expect(page.voice().closest(".field")?.textContent).toContain("铃音");
  expect(page.voice().value).toBe(link);
  expect(page.requests).not.toContain(link);
  expect(page.requests.filter(p => p.includes("/voices/fish"))).toEqual([ID, nextId].map(id => `/api/voices/fish/${id}`));
});

it.each([() => new Response(null, { status: 503 }), () => Response.json({ name: null })])(
  "keeps a voice ID usable when its name is unavailable", async detail => {
    const page = await openSettings({ detail });
    await vi.waitFor(() => expect(page.voice().closest(".field")?.textContent).toContain("未能获取声音名称"));
    expect(page.voice().value).toBe(ID);
    page.button("保存生成设置").click();
    await vi.waitFor(() => expect(page.writes[0]?.tts?.fishVoice).toBe(ID));
  },
);

it("normalizes a pasted Fish link before switching providers and keeps the Gemini draft", async () => {
  const page = await openSettings();
  page.voice().value = `https://fish.audio/m/${ID}/`;
  page.button("Gemini").click();
  const style = page.el.querySelector<HTMLTextAreaElement>("[name=geminiStyle]")!;
  style.value = "轻声";
  page.button("保存生成设置").click();
  await vi.waitFor(() => expect(page.writes[0]?.tts).toMatchObject({ provider: "gemini", fishVoice: ID, geminiStyle: "轻声" }));
});
