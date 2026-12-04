// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { PageContent } from "../../src/adapters/types";
import { LibraryAudioEngine } from "../../src/speech/LibraryAudioEngine";
import { startReader } from "../../app/web/reader";
import type { ChapterAudioManifest } from "../../app/shared/api";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("selects a complete recording before play, stops on a missing version and resumes in default mode", async () => {
  history.replaceState(null, "", "/novel/10/101.html");
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("speechSynthesis", { getVoices: () => { throw new Error("Library reader initialized system speech"); } });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  const media: HTMLMediaElement[] = [];
  const plays: string[] = [];
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    media.push(this);
    plays.push(this.getAttribute("src")!);
  });

  const requests: string[] = [];
  const preferences: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.origin);
    requests.push(`${init?.method ?? "GET"} ${path}`);
    const reply = (value: unknown) => Response.json(value);
    if (url.pathname.startsWith("/api/kv/")) {
      if (init?.method === "PUT" && url.pathname.endsWith(".settings")) {
        const { value } = JSON.parse(String(init.body));
        preferences.push(JSON.parse(value));
      }
      return reply({ value: null });
    }
    if (url.pathname === "/api/catalog/10") return reply({ bookId: "10", volumes: [] });
    if (url.pathname === "/api/page") {
      const chapterId = url.searchParams.get("chapter")!;
      const path = `${location.origin}/novel/10/${chapterId}.html`;
      return reply({ bookId: "10", bookTitle: "书", chapterId, chapterTitle: chapterId, pageIndex: 0,
        url: path, chapterUrl: path, paragraphs: [0, 1].map(i => ({ id: `${chapterId}:0:${i}`, text: "正文" + i })),
        nextType: chapterId === "101" ? "next-chapter" : "end", nextUrl: `${location.origin}/novel/10/102.html`,
      } satisfies PageContent);
    }
    if (url.pathname.endsWith("/audio-meta")) {
      const chapterId = url.pathname.split("/").at(-2)!;
      const versions = (chapterId === "101" ? ["a", "b"] : ["a"]).map(id => ({ id, label: id, isDefault: id === "a", bytes: 12 }));
      const version = url.searchParams.get("version") ?? "a";
      return reply({ chapterId, versions, silent: false, cues: chapterId === "101" ? [] : [0, 1].map(i => ({ pageIndex: 0, paragraphIndex: i, start: i, end: i + 1 })),
        ...(versions.some(v => v.id === version) ? { selectedVersion: version, audioUrl: `/audio/${chapterId}/${version}` } : {}),
      } satisfies ChapterAudioManifest);
    }
    throw new Error(`Unexpected request ${path}`);
  });

  const reader = startReader({ version: "test", siteOrigin: location.origin, auth: false, loggedIn: true, ffmpeg: false },
    { exit: () => undefined });
  try {
    const root = () => document.querySelector("#bili-reader-host")!.shadowRoot!;
    const picker = () => root().querySelector<HTMLSelectElement>('select[aria-label="播放版本"]')!;
    const play = () => root().querySelector<HTMLButtonElement>(".br-play")!.click();
    const pick = (id: string) => {
      picker().value = id;
      picker().dispatchEvent(new Event("change"));
    };
    await vi.waitFor(() => expect(picker().options.length).toBe(3));
    expect(plays).toEqual([]);
    pick("b");
    await vi.waitFor(() => expect(preferences.at(-1)?.libraryVersion).toBe("b"));
    expect(Object.keys(preferences.at(-1)!).sort()).toEqual(["fontFamily", "fontSize", "libraryVersion", "lineHeight", "rate", "theme"]);
    play();
    await vi.waitFor(() => expect(plays).toEqual(["/audio/101/b"]));
    const audio = media.at(-1)!;
    Object.defineProperty(audio, "duration", { value: 2, configurable: true });
    audio.dispatchEvent(new Event("loadedmetadata"));
    const seek = root().querySelector<HTMLInputElement>('[aria-label="章节播放位置"]')!;
    expect(seek.hidden).toBe(false);
    seek.value = "1.5";
    seek.dispatchEvent(new Event("change"));
    expect(audio.currentTime).toBe(1.5);
    expect(root().querySelector("p.active")).toBeNull();
    const viewport = root().querySelector<HTMLElement>(".br-scroll")!;
    const nextChapter = root().querySelector<HTMLElement>('[data-id="102:0:0"]')!;
    viewport.getBoundingClientRect = () => new DOMRect(0, 0, 400, 800);
    nextChapter.getBoundingClientRect = () => new DOMRect(0, 1500, 400, 60);
    const scrollTo = vi.fn();
    viewport.scrollTo = scrollTo;
    media.at(-1)!.dispatchEvent(new Event("ended"));
    await vi.waitFor(() => expect(root().querySelector(".br-player-status")?.textContent).toContain("缺少所选版本"));
    expect(plays).toEqual(["/audio/101/b"]);
    expect(scrollTo).toHaveBeenCalledWith({ top: 1260, behavior: "smooth" });
    expect(root().querySelector("p.active")).toBeNull();
    pick("");
    play();
    await vi.waitFor(() => expect(plays).toEqual(["/audio/101/b", "/audio/102/a"]));
    audio.currentTime = 1.5;
    audio.dispatchEvent(new Event("timeupdate"));
    expect(root().querySelector("p.active")?.getAttribute("data-id")).toBe("102:0:1");
    expect(requests.some(r => r.startsWith("POST") || r.includes("/api/segments") || r.includes("/api/settings"))).toBe(false);
  } finally {
    reader.dispose();
  }
});

it("seeks after metadata and resumes at the same second after a system pause", async () => {
  const audio = document.createElement("audio");
  const play = vi.spyOn(audio, "play").mockResolvedValue(undefined);
  vi.spyOn(audio, "pause").mockImplementation(() => audio.dispatchEvent(new Event("pause")));
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  let ready = false;
  let position = 0;
  Object.defineProperties(audio, {
    readyState: { get: () => Number(ready) },
    duration: { value: 30 },
    currentTime: { get: () => position, set: (t: number) => {
      if (!ready) throw new Error("Seeking before loadedmetadata");
      position = t;
    } },
  });
  const p = { id: "101:0:1", chapterId: "101", pageIndex: 0, indexInPage: 1, pageUrl: "/novel/10/101.html" };
  const manifest = { chapterId: "101", versions: [], selectedVersion: "a", audioUrl: "/whole.mp3", silent: false,
    cues: [{ pageIndex: 0, paragraphIndex: 1, start: 12, end: 30 }] };
  const player = new LibraryAudioEngine({
    cursor: () => p, paragraph: () => p, manifest: () => manifest, fixedVersion: () => undefined,
    nextChapter: async () => undefined, onChapter: () => undefined, onCue: () => undefined, onTrack: () => undefined, onState: () => undefined,
  }, audio);
  player.play();
  await vi.waitFor(() => expect(player.state).toBe("playing"));
  expect(position).toBe(0);
  ready = true;
  audio.dispatchEvent(new Event("loadedmetadata"));
  expect(position).toBe(12);

  audio.dispatchEvent(new Event("pause"));
  expect(play).toHaveBeenCalledTimes(2);
  audio.dispatchEvent(new Event("pause"));
  expect(player.state).toBe("paused");
  player.toggle();
  expect(player.state).toBe("playing");
  expect(play).toHaveBeenCalledTimes(3);
  audio.currentTime = 18;
  clock.mockReturnValue(9000);
  audio.dispatchEvent(new Event("pause"));
  expect(player.state).toBe("paused");
  expect(play).toHaveBeenCalledTimes(3);
  player.toggle();
  expect(audio.currentTime).toBe(18);
  player.pause();
  expect(player.state).toBe("paused");
  expect(play).toHaveBeenCalledTimes(4);
});
