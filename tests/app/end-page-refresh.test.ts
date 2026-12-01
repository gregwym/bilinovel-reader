// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig } from "../../app/server/config";
import { createApp } from "../../app/server/http";
import { createServices } from "../../app/server/services";
import type { PageContent } from "../../src/adapters/types";

/**
 * Book 5370, 2026-12-01: chapter 344178 was cached while it was the newest one,
 * so its last page said "end". The site added 344851, 346224 and 347580 later
 * (catalog "最后更新 2026-11-22"); its page now links on to 344851.
 */
const origin = "https://www.bilinovel.com";
const u = (id: string) => `${origin}/novel/5370/${id}.html`;
const pageHtml = `<script>var ReadParams={url_previous:'/novel/5370/344177.html',
  url_next:'/novel/5370/344851.html',articleid:'5370',chapterid:'344178',articlename:'书',chaptername:'第十章'};</script>
  <h1 id="atitle">第十章</h1><div id="acontent"><p>本章最后一段。</p></div>
  <div id="footlink"><a class="prevlink" href="/novel/5370/344177.html">上一章</a><a class="nextlink" href="/novel/5370/344851.html">下一章</a></div>`;
// HTTP 200 with only the start of the chapter (as the site sends without its `night` cookie).
const partialHtml = pageHtml.replace("<p>本章最后一段。</p>", "<p>本章开头的一段文字，源站只发来了这么多，后面的内容没有加载出来。</p><p>內容加載失敗！請刷新或更換瀏覽器</p>");
const stale: PageContent = {
  bookId: "5370", bookTitle: "书", chapterId: "344178", chapterTitle: "第十章", pageIndex: 0, url: u("344178"), chapterUrl: u("344178"),
  paragraphs: [{ id: "344178:0:0", text: "本章最后一段。" }], nextType: "end", nextUrl: `${origin}/novel/5370/catalog`,
};

const dirs: string[] = [];
const opened: ReturnType<typeof createServices>[] = [];
function setup(site: () => Response) {
  const dir = mkdtempSync(join(tmpdir(), "bili-end-page-"));
  dirs.push(dir);
  const requests: string[] = [];
  const s = createServices(loadConfig({ DATA_DIR: join(dir, "data"), LIBRARY_DIR: join(dir, "library"), SITE_REQUEST_INTERVAL_MS: "0" }, dir), "test", {
    fetch: async (url) => {
      requests.push(url);
      return site();
    },
  });
  s.jobs.setPaused(true);
  opened.push(s);
  s.db.run("insert into pages values(?,?,?,?,?)", "5370", "344178", 0, JSON.stringify(stale), 1);
  const open = async () => (await (await createApp(s).request("/api/page?book=5370&chapter=344178&page=0")).json()) as PageContent;
  return { s, open, requests };
}

afterEach(() => {
  for (const s of opened.splice(0)) {
    s.jobs.stop();
    s.db.close();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("asks the site again for a cached last page, so chapters added since then are reached", async () => {
  const { s, open, requests } = setup(() => new Response(pageHtml));
  expect(await open()).toMatchObject({ nextType: "next-chapter", nextUrl: u("344851") });
  expect(s.source.cachedPage("5370", "344178", 0)).toMatchObject({ nextType: "next-chapter", nextUrl: u("344851") });
  expect(requests).toEqual([u("344178")]);
  // No longer a last page: served from the cache again.
  await open();
  expect(requests).toEqual([u("344178")]);
});

it("keeps a complete cached last page when the site sends only part of it", async () => {
  let site = () => new Response(partialHtml);
  const { s, open } = setup(() => site());
  expect(await open()).toMatchObject({ nextType: "end", paragraphs: stale.paragraphs });
  expect(s.source.cachedPage("5370", "344178", 0)).toEqual(stale);
  site = () => new Response("gone", { status: 404 });
  expect(await open()).toMatchObject({ paragraphs: stale.paragraphs });
});

it("keeps the cached last page when the site cannot be reached", async () => {
  const { open, requests } = setup(() => new Response("gone", { status: 404 }));
  expect(await open()).toMatchObject({ nextType: "end", paragraphs: stale.paragraphs });
  expect(requests.length).toBeGreaterThan(0);
});
