// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../../app/server/config";
import { createServices } from "../../app/server/services";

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
    services.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
