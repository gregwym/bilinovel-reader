import { ContentUnavailableError, FetchError, ParseError, type Catalog, type ChapterNav, type PageContent, type SiteAdapter } from "../../src/adapters/types";
import { parseChapterUrl, buildPageUrl } from "../../src/adapters/bilinovel/url";
import { Reader, type ReaderHost } from "../../src/reader/Reader";
import { ProgressStore, SettingsStore, type KeyValueStore } from "../../src/reader/ProgressStore";
import type { AppInfo, ChapterAudioManifest } from "../shared/api";
import { api } from "./api";

const imageUrl = (url: string) => `/api/img?url=${encodeURIComponent(url)}`;
/** A volume's cover through the server (its own, else the book's). */
export const volumeCover = (bookId: string, volumeIndex: number) => `/api/books/${bookId}/volumes/${volumeIndex}/cover`;

/** Replaces the site's origin with the app's (the reader mirrors page URLs in the address bar). */
function local(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const u = new URL(url, location.origin);
    return /^\/novel\//.test(u.pathname) ? `${location.origin}${u.pathname}` : url;
  } catch {
    return url;
  }
}

/** Reads book content through the library server. */
export class LibraryAdapter implements SiteAdapter {
  readonly name = "library";

  constructor(private readonly signal?: AbortSignal) {}

  canHandle(url: URL): boolean {
    return parseChapterUrl(url) !== null;
  }

  pageUrl(bookId: string, chapterId: string, pageIndex: number): string {
    return buildPageUrl(location.origin, bookId, chapterId, pageIndex);
  }

  async parseDocument(_doc: Document, url: URL): Promise<PageContent> {
    return this.fetchPage(url.href);
  }

  async loadCurrentPage(_doc: Document, url: URL): Promise<PageContent> {
    return this.fetchPage(url.href);
  }

  async fetchPage(url: string): Promise<PageContent> {
    const info = parseChapterUrl(new URL(url, location.origin));
    if (!info) throw new ParseError("Not a chapter page", url);
    const res = await fetch(`/api/page?book=${info.bookId}&chapter=${info.chapterId}&page=${info.pageIndex}`, { signal: this.signal }).catch(() => {
      throw new FetchError("无法连接服务器", url);
    });
    const data = (await res.json().catch(() => ({}))) as PageContent & {
      error?: string;
      code?: string;
      status?: number;
      nav?: ChapterNav;
      excerpt?: string;
      partial?: number;
    };
    if (!res.ok) {
      if (res.status === 401 && !this.signal?.aborted) location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
      if (data.code === "unavailable") throw new ContentUnavailableError(data.error ?? "网站没有返回正文", url, data.nav, data.excerpt, data.partial);
      if (data.code === "parse") throw new ParseError(data.error ?? "无法解析页面", url);
      throw new FetchError(data.error ?? `HTTP ${res.status}`, url, data.status ?? res.status, data.code === "challenge");
    }
    return {
      ...data,
      url: local(data.url)!,
      chapterUrl: local(data.chapterUrl)!,
      nextUrl: data.nextType === "end" ? data.nextUrl : local(data.nextUrl),
      prev: data.prev ? { ...data.prev, url: local(data.prev.url)! } : undefined,
      paragraphs: data.paragraphs.map((p) => (p.imageUrl ? { ...p, imageUrl: imageUrl(p.imageUrl) } : p)),
    };
  }

  async fetchCatalog(bookId: string): Promise<Catalog> {
    const catalog = await api.get<Catalog>(`/api/catalog/${bookId}`);
    return {
      ...catalog,
      volumes: catalog.volumes.map((v, vi) => ({
        ...v,
        cover: v.cover ? volumeCover(bookId, vi) : undefined,
        chapters: v.chapters.map((c) => ({ ...c, url: local(c.url) })),
      })),
    };
  }

  bookCover(bookId: string): string {
    return `/api/books/${bookId}/cover`;
  }
}

/**
 * Reader settings and progress on the server, with a local copy for when it
 * can't be reached. What changed offline is sent when the server is back, so
 * reading offline moves the progress on every device.
 */
export class ServerKvStore implements KeyValueStore {
  async get(key: string): Promise<string | null> {
    if (this.unsent(key)) {
      const value = this.local(key);
      if (value !== null) await this.send(key, value);
      return value;
    }
    try {
      const { value } = await api.get<{ value: string | null }>(`/api/kv/${encodeURIComponent(key)}`);
      if (value !== null) this.local(key, value);
      return value ?? this.local(key);
    } catch {
      return this.local(key);
    }
  }

  async set(key: string, value: string): Promise<void> {
    this.local(key, value);
    await this.send(key, value);
  }

  private async send(key: string, value: string): Promise<void> {
    try {
      await api.put(`/api/kv/${encodeURIComponent(key)}`, { value });
      this.unsent(key, false);
    } catch {
      this.unsent(key, true);
    }
  }

  private unsent(key: string, set?: boolean): boolean {
    try {
      if (set === true) localStorage.setItem(`library.unsent.${key}`, "1");
      if (set === false) localStorage.removeItem(`library.unsent.${key}`);
      return localStorage.getItem(`library.unsent.${key}`) === "1";
    } catch {
      return false;
    }
  }

  private local(key: string, value?: string): string | null {
    try {
      if (value !== undefined) localStorage.setItem(`library.${key}`, value);
      return localStorage.getItem(`library.${key}`);
    } catch {
      return null;
    }
  }
}

export function startReader({ version, siteOrigin }: AppInfo, { exit, onPlaybackChange }: Pick<ReaderHost, "exit" | "onPlaybackChange">): Reader {
  const kv = new ServerKvStore();
  const requests = new AbortController();
  const host: ReaderHost = {
    exit,
    onPlaybackChange,
    onDispose: () => requests.abort(),
    openOriginal: (url) => {
      const u = new URL(url, location.origin);
      window.open(`${siteOrigin}${u.pathname}`, "_blank", "noopener");
    },
    libraryAudio: (bookId, chapterId, version) => {
      const query = version ? `?version=${encodeURIComponent(version)}` : "";
      return api.get<ChapterAudioManifest>(`/api/books/${bookId}/chapters/${chapterId}/audio-meta${query}`);
    },
  };
  const reader = new Reader(new LibraryAdapter(requests.signal), new ProgressStore(kv), new SettingsStore(kv, true), version, host);
  void reader.start();
  return reader;
}
