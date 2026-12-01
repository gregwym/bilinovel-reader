// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../../app/server/config";
import { createApp } from "../../app/server/http";
import { createServices } from "../../app/server/services";
import type { Catalog, PageContent } from "../../src/adapters/types";

/**
 * Book 5370, 2026-12-01: chapter 344178 was cached while it was the newest one,
 * so its last page says "end". The site added 344851, 346224 and 347580 later,
 * and the saved catalog lists them.
 */
const origin = "https://www.bilinovel.com";
const u = (id: string) => `${origin}/novel/5370/${id}.html`;
const lastPage = (next: Pick<PageContent, "nextType" | "nextUrl">): PageContent => ({
  bookId: "5370", bookTitle: "书", chapterId: "344178", chapterTitle: "椎名日和特典", pageIndex: 0, url: u("344178"), chapterUrl: u("344178"),
  paragraphs: [{ id: "344178:0:0", text: "本章最后一段。" }], ...next,
});
const stale = lastPage({ nextType: "end", nextUrl: `${origin}/novel/5370/catalog` });
const catalog = (...chapters: Catalog["volumes"][number]["chapters"]): Catalog => ({ bookId: "5370", volumes: [{ title: "卷", chapters }] });
const ch = (chapterId: string) => ({ title: chapterId, chapterId, url: u(chapterId) });

const dirs: string[] = [];
const opened: ReturnType<typeof createServices>[] = [];
function open(page: PageContent, saved: Catalog) {
  const dir = mkdtempSync(join(tmpdir(), "bili-catalog-next-"));
  dirs.push(dir);
  const requests: string[] = [];
  const s = createServices(loadConfig({ DATA_DIR: join(dir, "data"), LIBRARY_DIR: join(dir, "library"), SITE_REQUEST_INTERVAL_MS: "0" }, dir), "test", {
    fetch: async (url) => {
      requests.push(url);
      return new Response("unexpected", { status: 404 });
    },
  });
  s.jobs.setPaused(true);
  opened.push(s);
  s.db.run("insert into books(id,title,catalog,catalog_at,added_at,follow) values(?,?,?,?,?,0)", "5370", "书", JSON.stringify(saved), 1, 1);
  s.db.run("insert into pages values(?,?,?,?,?)", "5370", page.chapterId, page.pageIndex, JSON.stringify(page), 1);
  const get = async () => (await (await createApp(s).request("/api/page?book=5370&chapter=344178&page=0")).json()) as PageContent;
  return { get, requests };
}

afterEach(() => {
  for (const s of opened.splice(0)) {
    s.jobs.stop();
    s.db.close();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("goes on from a chapter's last page to the next chapter of the saved catalog, without asking the site", async () => {
  const { get, requests } = open(stale, catalog(ch("344177"), ch("344178"), ch("344851"), ch("346224"), ch("347580")));
  expect(await get()).toMatchObject({ chapterId: "344178", nextType: "next-chapter", nextUrl: u("344851"), paragraphs: stale.paragraphs });
  expect(requests).toEqual([]);
});

it("keeps the page's own link when the catalog has no link for the next entry", async () => {
  const page = lastPage({ nextType: "next-chapter", nextUrl: u("344851") });
  const { get } = open(page, catalog(ch("344178"), { title: "堀北铃音特典" }, ch("346224")));
  expect(await get()).toMatchObject({ nextType: "next-chapter", nextUrl: u("344851") });
});

it("ends after the catalog's last chapter", async () => {
  const { get } = open(stale, catalog(ch("344177"), ch("344178")));
  expect(await get()).toMatchObject({ nextType: "end" });
});
