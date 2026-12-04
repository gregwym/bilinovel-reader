// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig, Settings } from "../../app/server/config";
import { createServices } from "../../app/server/services";
import { createApp } from "../../app/server/http";
import { Db } from "../../app/server/db";
import { Tts } from "../../app/server/tts";
import { Ffmpeg } from "../../app/server/audio/ffmpeg";

it("looks up stored Fish voice names by ID without fetching an account or public voice catalogue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bili-fish-names-"));
  const urls: string[] = [];
  const config = loadConfig({ DATA_DIR: join(dir, "data"), LIBRARY_DIR: join(dir, "library"), FISH_API_KEY: "test-key" }, dir);
  const services = createServices(config, "test", {
    request: async req => {
      urls.push(req.url);
      return { status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify({ title: "保存的音色" })).buffer };
    },
  });
  try {
    const voice = "55b8a77225e8423bbde90e0b9c1a85c3";
    await services.tts.loadFishNames([voice]);
    expect(urls).toEqual([`https://api.fish.audio/model/${voice}`]);
    expect(services.tts.voiceLabel({ provider: "fish", model: "s2.1-pro-free", voice })).toBe("Fish Audio · 保存的音色");
    await services.tts.loadFishNames([voice]);
    expect(urls).toHaveLength(1);
  } finally {
    services.jobs.stop();
    services.planner.stop();
    await services.backup.saveAll();
    services.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps resolved names across a server restart without repeating the Fish request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bili-fish-name-cache-"));
  const config = loadConfig({ FISH_API_KEY: "test-key" }, dir);
  const voice = "55b8a77225e8423bbde90e0b9c1a85c3";
  const request = vi.fn(async () => ({ status: 200, headers: {}, body: new TextEncoder().encode('{"title":"初春"}').buffer }));
  let db = new Db(join(dir, "library.db"));
  const open = () => new Tts(db, new Settings(db, config), new Ffmpeg(), dir, dir, request);
  try {
    await open().loadFishNames([voice]);
    db.close();
    db = new Db(join(dir, "library.db"));
    const restarted = open();
    expect(restarted.voiceLabel({ provider: "fish", model: "s3-pro-free", voice })).toBe("Fish Audio · 初春");
    expect(restarted.versionLabel("gemini|model|Kore|saved-style")).toBe("gemini · model · Kore · saved-style");
    await restarted.loadFishNames([voice]);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("resolves one input ID and reuses its name in book and audio version labels", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bili-fish-name-api-"));
  const voice = "55b8a77225e8423bbde90e0b9c1a85c3";
  const urls: string[] = [];
  const services = createServices(loadConfig({ DATA_DIR: join(dir, "data"), LIBRARY_DIR: join(dir, "library"), FISH_API_KEY: "test-key" }, dir), "test", {
    request: async req => {
      urls.push(req.url);
      return { status: 200, headers: {}, body: new TextEncoder().encode('{"title":"初春"}').buffer };
    },
  });
  try {
    const app = createApp(services);
    const path = `/api/voices/fish/${voice}`;
    expect(await (await app.request(path)).json()).toEqual({ name: "初春" });
    expect(await (await app.request(path)).json()).toEqual({ name: "初春" });
    expect((await app.request("/api/voices/fish/not-an-id")).status).toBe(400);
    expect((await app.request("/api/voices/fish")).status).toBe(404);
    const protectedApp = createApp({ ...services, config: { ...services.config, password: "fixture-password" } });
    expect((await protectedApp.request(path)).status).toBe(401);
    const profile = `fish|s3-pro-free|${voice}`;
    services.settings.update({ tts: { ...services.settings.get().tts, provider: "fish", fishModel: "s3-pro-free", fishVoice: voice } });
    services.db.run("insert into books(id,title,added_at,follow) values('10','书',1,0)");
    services.db.run("insert into chapter_audio(book_id,chapter_id,profile,file,bytes,updated_at) values('10','100',?,'',0,1)", profile);
    const book = await (await app.request(`/api/books/10?version=${encodeURIComponent(profile)}`)).json();
    expect(book.profileLabel).toContain("初春");
    expect(book.profileLabel).toContain("s3-pro-free");
    expect(services.library.versions("10", "100")[0].label).toContain("初春");
    expect(services.library.versions("10", "100")[0].label).toContain("s3-pro-free");
    const versions = await (await app.request("/api/books/10/voices")).json();
    expect(versions.voices[0].label).toBe("Fish Audio · 初春 · s3-pro-free");
    expect(urls).toEqual([`https://api.fish.audio/model/${voice}`]);
  } finally {
    services.jobs.stop();
    services.planner.stop();
    await services.backup.saveAll();
    services.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("shares concurrent lookups by ID and leaves successful cached names intact when another lookup fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bili-fish-name-flight-"));
  const db = new Db(join(dir, "library.db"));
  const known = "a".repeat(32), unavailable = "b".repeat(32);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const request = vi.fn(async (req: { url: string }) => {
    await pending;
    return { status: req.url.endsWith(known) ? 200 : 503, headers: {}, body: new TextEncoder().encode('{"title":"初春"}').buffer };
  });
  const tts = new Tts(db, new Settings(db, loadConfig({ FISH_API_KEY: "test-key" }, dir)), new Ffmpeg(), dir, dir, request);
  try {
    const first = tts.loadFishNames([known, known, unavailable]);
    const second = tts.loadFishNames([known, unavailable]);
    expect(request).toHaveBeenCalledTimes(2);
    finish();
    await Promise.all([first, second]);
    await tts.loadFishNames([known, unavailable]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(tts.fishVoiceName(known)).toBe("初春");
    expect(tts.fishVoiceName(unavailable)).toBeUndefined();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
