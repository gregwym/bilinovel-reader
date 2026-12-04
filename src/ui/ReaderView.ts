import type { ChapterAudioVersion } from "../../app/shared/api";
import type { TrackPosition } from "../speech/PageSpeechEngine";
import type { Catalog, CatalogChapter, FrameHost, Paragraph } from "../adapters/types";
import type { PlayerState } from "../speech/SpeechPlayer";
import type { VoiceInfo } from "../speech/VoiceManager";
import { AZURE_PRESET_VOICES, type AzureVoice } from "../speech/AzureSpeechEngine";
import { GOOGLE_PRESET_VOICES } from "../speech/GoogleSpeechEngine";
import { GEMINI_DEFAULT_STYLE, GEMINI_PRESET_MODELS, GEMINI_VOICES } from "../speech/GeminiSpeechEngine";
import { FISH_MODELS, parseFishVoice } from "../speech/FishSpeechEngine";
import { PAGE_AHEAD_OPTIONS } from "../speech/PageSpeechEngine";
import {
  FONT_SIZE_RANGE,
  LINE_HEIGHT_OPTIONS,
  RATE_OPTIONS,
  type CloudProvider,
  type PageProvider,
  type Settings,
  type Theme,
  type TtsEngine,
} from "../reader/ProgressStore";
import { h, svg } from "../utils/dom";
import { ICONS } from "./icons";
import css from "./styles.css?inline";

export interface ViewAction {
  label: string;
  onClick: () => void;
  primary?: boolean;
}

export interface ViewCallbacks {
  onExit(): void;
  onReenter(): void;
  onNearEnd(): void;
  /** Topmost visible paragraph changed because the user scrolled. */
  onVisibleParagraph(id: string): void;
  onParagraphTap(id: string): void;
  onReadFromHere(id: string): void;
  onTogglePlay(): void;
  onPrev(): void;
  onNext(): void;
  onRate(rate: number): void;
  onSeek?(seconds: number): void;
  onVoice(voiceURI: string | undefined): void;
  onSettings(settings: Settings): void;
  /** New Azure/Google key entered (empty string clears it). */
  onCloudKey(provider: CloudProvider, key: string): void;
  /** Speak a short sample with the cloud voice (called from a tap). */
  onCloudTest(provider: CloudProvider): void;
  /** Try the cloud service again now after it fell back to the system voice. */
  onCloudRetry(provider: CloudProvider): void;
  /** Delete the locally cached audio of a page engine (Gemini, Fish Audio). */
  onClearCache(provider: PageProvider): void;
  onCopyDiagnostics(): void;
  onOpenOriginal(): void;
  onRestartChapter(): void;
  onOpenToc(): void;
  onTocStep(step: TocStep): void;
  onTocPage(pageIndex: number): void;
  onTocChapter(chapter: CatalogChapter): void;
  onTocRetry(): void;
  /** The "previous page/chapter" button above the loaded content. */
  onTopNav(): void;
}

export interface CloudState {
  voices: AzureVoice[];
  keySet: boolean;
  status: string;
  /** Usage line shown under the settings. */
  usage: string;
  fallback: boolean;
  /** Gemini only: TTS models offered by the API. */
  models?: string[];
}

const PRESET_VOICES: Record<CloudProvider, AzureVoice[]> = {
  azure: AZURE_PRESET_VOICES,
  google: GOOGLE_PRESET_VOICES,
  gemini: GEMINI_VOICES,
  fish: [{ shortName: "", label: "模型默认声音", locale: "" }],
};
const CLOUD_LABELS: Record<CloudProvider, { name: string; keyHint: string }> = {
  azure: { name: "Azure", keyHint: "粘贴 Speech 资源密钥" },
  google: { name: "Google", keyHint: "粘贴 Google Cloud API 密钥" },
  gemini: { name: "Gemini", keyHint: "粘贴 AI Studio 的 Gemini API 密钥" },
  fish: { name: "Fish Audio", keyHint: "粘贴 Fish Audio 的 API 密钥" },
};

/** Row of toggle buttons, one pressed. */
function seg<T>(options: [T, string][], current: T, onPick: (v: T) => void): HTMLElement {
  return h(
    "div",
    { class: "br-seg" },
    ...options.map(([value, label]) =>
      h("button", { "aria-pressed": value === current ? "true" : "false", onclick: () => onPick(value) }, label),
    ),
  );
}

export interface ViewOptions {
  library?: boolean;
  /** Speech engines offered (default: all). */
  engines?: TtsEngine[];
  /** Services whose keys an app hosting the reader keeps. */
  managedKeys?: CloudProvider[];
  /** Label of the leave button (default: "退出阅读模式"). */
  exitLabel?: string;
}

export type TocStep = "prev-chapter" | "prev-page" | "next-page" | "next-chapter";

export interface TocState {
  chapterId?: string;
  chapterTitle?: string;
  pageIndex?: number;
  pageCount?: number;
  catalog?: Catalog;
  loading: boolean;
  error?: string;
}

export const formatRate = (r: number): string => `${Number.isInteger(r * 10) ? r.toFixed(1) : String(r)}x`;

export type StatusKind = "idle" | "loading" | "error" | "end";

const USER_SCROLL_GRACE_MS = 4000;

/**
 * An illustration that failed is asked for once more past the browser's cache
 * (which may hold a broken copy for good: the server's answers are kept as
 * immutable), then shown again; only a second failure marks it broken.
 */
export async function retryImage(img: HTMLImageElement, fig: HTMLElement, load: typeof fetch = fetch): Promise<void> {
  const src = img.getAttribute("src");
  if (!src) return void fig.classList.add("broken");
  img.addEventListener("error", () => fig.classList.add("broken"), { once: true });
  // Cross-origin (the userscript on the site): opaque, but still refreshes the cache.
  await load(src, { cache: "reload", mode: "no-cors", credentials: "same-origin" }).catch(() => undefined);
  img.removeAttribute("src");
  img.setAttribute("src", src);
}

/**
 * All DOM for the reader, mounted in a Shadow DOM so the site's CSS cannot
 * leak in (and ours cannot leak out). The original page is only hidden by an
 * overlay plus a reversible scroll lock; it is never modified.
 */
export class ReaderView {
  private host!: HTMLElement;
  private shadow!: ShadowRoot;
  private root!: HTMLElement;
  private titleEl!: HTMLElement;
  private subtitleEl!: HTMLElement;
  private bannerEl!: HTMLElement;
  private scrollEl!: HTMLElement;
  private contentEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private sentinel!: HTMLElement;
  private chipEl!: HTMLButtonElement;
  private playerEl!: HTMLElement;
  private playerStatusEl!: HTMLElement;
  private playBtn!: HTMLButtonElement;
  private playIcon!: HTMLElement;
  private libraryVersions: ChapterAudioVersion[] = [];
  private libraryPicker?: HTMLElement;
  private librarySeek?: HTMLInputElement;
  private rateLabel!: HTMLElement;
  private rateSelect!: HTMLSelectElement;
  private sheetEl?: HTMLElement;
  private tocEl?: HTMLElement;
  private tocState?: TocState;
  private topNavEl!: HTMLElement;
  private pillEl!: HTMLButtonElement;
  private fatalEl?: HTMLElement;
  private frameLayer!: HTMLElement;
  private frameMessage!: HTMLElement;
  private frameCancel?: () => void;

  /** Paragraph elements in document order, for fast visibility lookup. */
  private paraEls: HTMLElement[] = [];
  private byId = new Map<string, HTMLElement>();
  private activeId?: string;
  private selectedId?: string;
  private lastUserScroll = 0;
  private lastReportedTop?: string;
  /** Paragraph a restore/jump wants at the top, kept until the user scrolls (content may still be loading). */
  private anchor?: { id: string; since: number };
  private scrollRaf = 0;
  private chipTimer?: ReturnType<typeof setTimeout>;
  private savedPageStyles?: { html: string; body: string };
  /** The page's background and theme-color metas while the reader paints them (paintChrome). */
  private savedChrome?: { bg: string; bodyBg: string; metas: { el: HTMLMetaElement; content: string }[]; added?: HTMLMetaElement };
  private voices: VoiceInfo[] = [];
  private cloud: Record<CloudProvider, CloudState> = {
    azure: { voices: AZURE_PRESET_VOICES, keySet: false, status: "", usage: "", fallback: false },
    google: { voices: GOOGLE_PRESET_VOICES, keySet: false, status: "", usage: "", fallback: false },
    gemini: { voices: GEMINI_VOICES, keySet: false, status: "", usage: "", fallback: false, models: GEMINI_PRESET_MODELS },
    fish: { voices: PRESET_VOICES.fish, keySet: false, status: "", usage: "", fallback: false },
  };
  private observer?: IntersectionObserver;
  private readonly onThemeChange = () => this.applyTheme();
  private systemDark = globalThis.matchMedia?.("(prefers-color-scheme: dark)");

  constructor(
    private readonly cb: ViewCallbacks,
    private settings: Settings,
    private readonly version: string,
    private readonly options: ViewOptions = {},
  ) {}

  mount(): void {
    this.host = h("div", { id: "bili-reader-host" });
    this.host.style.cssText =
      "all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;";
    this.shadow = this.host.attachShadow({ mode: "open" });
    this.shadow.append(h("style", {}, css));
    this.build();
    document.documentElement.append(this.host);
    this.applySettings(this.settings);
    this.systemDark?.addEventListener?.("change", this.onThemeChange);
  }

  private build(): void {
    const iconBtn = (icon: string, label: string, onClick: () => void) =>
      h("button", { class: "br-icon-btn", "aria-label": label, title: label, onclick: onClick }, svg(icon));

    this.titleEl = h("span", {}, "");
    this.subtitleEl = h("span", { class: "br-subtitle" }, "");
    const top = h(
      "header",
      { class: "br-top" },
      iconBtn(ICONS.back, this.options.exitLabel ?? "退出阅读模式", () => this.cb.onExit()),
      h("div", { class: "br-title" }, this.titleEl, this.subtitleEl),
      iconBtn(ICONS.toc, "目录", () => this.cb.onOpenToc()),
      iconBtn(ICONS.more, "设置", () => this.openSheet()),
    );

    this.bannerEl = h("div", { class: "br-banner", hidden: true });
    this.contentEl = h("article", { class: "br-content", lang: "zh" });
    this.statusEl = h("div", { class: "br-status" });
    this.sentinel = h("div", { class: "br-sentinel" });
    this.topNavEl = h("div", { class: "br-topnav", hidden: true });
    this.scrollEl = h("main", { class: "br-scroll" }, this.topNavEl, this.contentEl, this.statusEl, this.sentinel);

    this.chipEl = h("button", { class: "br-chip", hidden: true }, "▶ 从这里开始朗读");
    this.chipEl.addEventListener("click", () => {
      const id = this.chipEl.dataset.id;
      this.hideChip();
      if (id) this.cb.onReadFromHere(id);
    });

    this.rateLabel = h("span", {}, "1.0x");
    this.rateSelect = h("select", { "aria-label": "语速" });
    for (const r of RATE_OPTIONS) this.rateSelect.append(h("option", { value: String(r) }, formatRate(r)));
    this.rateSelect.addEventListener("change", () => this.cb.onRate(Number(this.rateSelect.value)));

    if (this.options.library) {
      this.libraryPicker = h("label", { class: "br-rate", hidden: true }, h("span", {}, "版本"));
      this.librarySeek = h("input", { type: "range", min: 0, step: 0.1, hidden: true, style: "width:100%", "aria-label": "章节播放位置" });
      this.librarySeek.addEventListener("change", () => this.cb.onSeek?.(Number(this.librarySeek?.value)));
    }
    this.playIcon = h("span", { class: "br-play-icon" }, svg(ICONS.play));
    this.playBtn = h("button", { class: "br-play", "aria-label": "播放", onclick: () => this.cb.onTogglePlay() }, this.playIcon);
    this.playerStatusEl = h("div", { class: "br-player-status" });
    this.playerEl = h(
      "footer",
      { class: "br-player", "data-state": "idle" },
      h(
        "div",
        { class: "br-player-card" },
        this.playerStatusEl,
        this.librarySeek,
        h(
          "div",
          { class: "br-player-controls" },
          h("label", { class: "br-rate" }, this.rateLabel, this.rateSelect),
          iconBtn(ICONS.prev, "上一段", () => this.cb.onPrev()),
          this.playBtn,
          iconBtn(ICONS.next, "下一段", () => this.cb.onNext()),
          this.libraryPicker,
        ),
      ),
    );

    this.frameMessage = h("span", {}, "");
    this.frameLayer = h(
      "div",
      { class: "br-frame-layer" },
      h(
        "div",
        { class: "br-frame-bar" },
        this.frameMessage,
        h("button", { class: "br-btn", onclick: () => this.frameCancel?.() }, "取消"),
      ),
    );
    this.root = h(
      "div",
      { class: "br-root" },
      top,
      this.bannerEl,
      this.scrollEl,
      this.chipEl,
      this.playerEl,
      this.frameLayer,
    );
    this.pillEl = h("button", { class: "br-pill", hidden: true, onclick: () => this.cb.onReenter() }, "📖 阅读模式");
    this.shadow.append(this.root, this.pillEl);

    this.scrollEl.addEventListener("scroll", () => this.onScroll(), { passive: true });
    for (const ev of ["touchstart", "touchmove", "wheel"]) {
      this.scrollEl.addEventListener(ev, () => (this.lastUserScroll = Date.now()), { passive: true });
    }
    this.contentEl.addEventListener("click", (ev) => this.onContentClick(ev));

    this.observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) this.cb.onNearEnd();
      },
      { root: this.scrollEl, rootMargin: "0px 0px 150% 0px" },
    );
    this.observer.observe(this.sentinel);
  }

  /** Hosts page-loader iframes; shows them full-screen when a challenge needs the user. */
  readonly frameHost: FrameHost = {
    attach: (iframe) => {
      iframe.className = "br-loader-frame";
      this.frameLayer.append(iframe);
    },
    reveal: (_iframe, message, cancel) => {
      this.frameMessage.textContent = message;
      this.frameCancel = cancel;
      this.frameLayer.classList.add("visible");
    },
    detach: (iframe) => {
      iframe.remove();
      if (!this.frameLayer.querySelector("iframe")) this.frameLayer.classList.remove("visible");
    },
  };

  // ---------------------------------------------------------------------------
  // Visibility of the whole reader

  show(): void {
    this.root.hidden = false;
    this.pillEl.hidden = true;
    this.lockPageScroll();
    this.paintChrome();
  }

  collapse(showLauncher = true): void {
    this.closeSheet();
    this.closeToc();
    this.root.hidden = true;
    this.pillEl.hidden = !showLauncher;
    this.unlockPageScroll();
    this.restoreChrome();
  }

  dispose(): void {
    this.collapse(false);
    this.observer?.disconnect();
    this.systemDark?.removeEventListener?.("change", this.onThemeChange);
    cancelAnimationFrame(this.scrollRaf);
    clearTimeout(this.chipTimer);
    this.host.remove();
  }

  private lockPageScroll(): void {
    if (this.savedPageStyles) return;
    const html = document.documentElement;
    const body = document.body;
    this.savedPageStyles = { html: html.style.overflow, body: body?.style.overflow ?? "" };
    html.style.overflow = "hidden";
    if (body) body.style.overflow = "hidden";
  }

  private unlockPageScroll(): void {
    if (!this.savedPageStyles) return;
    document.documentElement.style.overflow = this.savedPageStyles.html;
    if (document.body) document.body.style.overflow = this.savedPageStyles.body;
    this.savedPageStyles = undefined;
  }

  /**
   * Gives the browser's own areas (the status bar, and around the page in
   * Safari: behind its toolbars and when scrolled past the ends) the bars'
   * colour, so the bars reach the edges of the screen.
   */
  private paintChrome(): void {
    if (this.root.hidden) return;
    const color = getComputedStyle(this.root).getPropertyValue("--chrome").trim();
    if (!color) return;
    const html = document.documentElement;
    if (!this.savedChrome) {
      const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
      this.savedChrome = { bg: html.style.backgroundColor, bodyBg: document.body?.style.backgroundColor ?? "", metas: metas.map((el) => ({ el, content: el.content })) };
      if (!metas.length && document.head) {
        const added = h("meta", { name: "theme-color" });
        document.head.append(added);
        this.savedChrome.added = added;
      }
    }
    // Safari 26 ignores theme-color and samples the body and the sticky bars
    // at the screen's edges instead (see .br-top in styles.css).
    html.style.backgroundColor = color;
    if (document.body) document.body.style.backgroundColor = color;
    for (const m of this.savedChrome.metas) m.el = setThemeColor(m.el, color);
    if (this.savedChrome.added) this.savedChrome.added = setThemeColor(this.savedChrome.added, color);
    this.resampleTint();
  }

  /**
   * Safari 26 samples the bars' colour only when a fixed element comes or goes
   * (WebKit's WebPage::didAddOrRemoveViewportConstrainedObjects), not when a
   * colour changes: add an invisible one for a frame.
   */
  private resampleTint(): void {
    const probe = h("div", { class: "br-tint-probe" });
    this.root.append(probe);
    requestAnimationFrame(() => requestAnimationFrame(() => probe.remove()));
  }

  private restoreChrome(): void {
    if (!this.savedChrome) return;
    document.documentElement.style.backgroundColor = this.savedChrome.bg;
    if (document.body) document.body.style.backgroundColor = this.savedChrome.bodyBg;
    for (const { el, content } of this.savedChrome.metas) setThemeColor(el, content);
    this.savedChrome.added?.remove();
    this.savedChrome = undefined;
  }

  // ---------------------------------------------------------------------------
  // Content

  setTitles(bookTitle: string, chapterTitle?: string): void {
    this.titleEl.textContent = bookTitle || "Bili Reader";
    this.subtitleEl.textContent = chapterTitle ?? "";
  }

  clearContent(): void {
    this.contentEl.replaceChildren();
    this.paraEls = [];
    this.byId.clear();
    this.activeId = undefined;
    this.selectedId = undefined;
    this.lastReportedTop = undefined;
    this.anchor = undefined;
    this.fatalEl?.remove();
    this.fatalEl = undefined;
    this.scrollEl.hidden = false;
    this.scrollEl.scrollTop = 0;
  }

  appendChapter(chapterId: string, title: string, paragraphs: Paragraph[]): void {
    const section = h(
      "section",
      { class: "br-chapter", "data-chapter-id": chapterId },
      h("h2", { class: "br-chapter-title" }, title || "　"),
    );
    this.contentEl.append(section);
    this.appendParagraphs(chapterId, paragraphs);
  }

  appendParagraphs(chapterId: string, paragraphs: Paragraph[]): void {
    const section = this.contentEl.querySelector<HTMLElement>(`section[data-chapter-id="${CSS.escape(chapterId)}"]`);
    if (!section) return;
    const frag = document.createDocumentFragment();
    for (const p of paragraphs) {
      const el = p.imageUrl ? this.renderImage(p) : h("p", { class: "br-p", "data-id": p.id }, p.text ?? "");
      this.byId.set(p.id, el);
      this.paraEls.push(el);
      frag.append(el);
    }
    section.append(frag);
    this.realignAnchor();
  }

  /** A note after the chapter's loaded text (not a paragraph: never read aloud or selected). */
  appendNotice(chapterId: string, text: string): void {
    const section = this.contentEl.querySelector<HTMLElement>(`section[data-chapter-id="${CSS.escape(chapterId)}"]`);
    section?.append(h("div", { class: "br-incomplete", role: "note" }, text));
  }

  private renderImage(p: Paragraph): HTMLElement {
    const img = h("img", { src: p.imageUrl, loading: "lazy", decoding: "async", alt: "插图" });
    const fig = h("figure", { class: "br-img", "data-id": p.id }, img);
    img.addEventListener("error", () => void retryImage(img, fig), { once: true });
    return fig;
  }

  /** Removes a chapter's DOM, keeping the visible content in place. */
  removeChapter(chapterId: string): void {
    const section = this.contentEl.querySelector<HTMLElement>(`section[data-chapter-id="${CSS.escape(chapterId)}"]`);
    if (!section) return;
    const height = section.offsetHeight;
    const above = section.getBoundingClientRect().bottom <= this.scrollEl.getBoundingClientRect().top;
    section.querySelectorAll<HTMLElement>("[data-id]").forEach((el) => this.byId.delete(el.dataset.id ?? ""));
    this.paraEls = this.paraEls.filter((el) => !section.contains(el));
    section.remove();
    if (above) this.scrollEl.scrollTop -= height;
  }

  setStatus(kind: StatusKind, message = "", actions: ViewAction[] = []): void {
    this.statusEl.replaceChildren();
    this.statusEl.dataset.kind = kind;
    if (kind === "idle") return;
    this.statusEl.append(h("div", {}, message));
    if (actions.length) this.statusEl.append(this.actionRow(actions, "br-status-actions"));
  }

  /** Button above the loaded content to load what comes before it (undefined hides it). */
  setTopNav(label: string | undefined): void {
    if ((this.topNavEl.textContent || undefined) === label && this.topNavEl.hidden === !label) return;
    const before = this.topNavEl.offsetHeight;
    this.topNavEl.replaceChildren();
    if (label) {
      this.topNavEl.append(h("button", { class: "br-btn", onclick: () => this.cb.onTopNav() }, label));
    }
    this.topNavEl.hidden = !label;
    // Keep the visible text in place when the button appears/disappears above it.
    const diff = this.topNavEl.offsetHeight - before;
    if (diff && this.scrollEl.scrollTop > 0) this.scrollEl.scrollTop += diff;
  }

  showBanner(text: string, actions: ViewAction[]): void {
    this.bannerEl.replaceChildren(
      h("div", { class: "br-banner-text" }, text),
      this.actionRow(actions, "br-banner-actions"),
    );
    this.bannerEl.hidden = false;
  }

  hideBanner(): void {
    this.bannerEl.hidden = true;
    this.bannerEl.replaceChildren();
  }

  get bannerVisible(): boolean {
    return !this.bannerEl.hidden;
  }

  /** Replaces the content area with a blocking error (nothing could be loaded). */
  showFatal(message: string, detail: string, actions: ViewAction[]): void {
    this.fatalEl?.remove();
    this.scrollEl.hidden = true;
    this.fatalEl = h(
      "div",
      { class: "br-fatal" },
      h("div", {}, message),
      detail ? h("div", { class: "br-fatal-detail" }, detail) : null,
      this.actionRow(actions, "br-status-actions"),
    );
    this.scrollEl.after(this.fatalEl);
  }

  private actionRow(actions: ViewAction[], cls: string): HTMLElement {
    return h(
      "div",
      { class: cls },
      ...actions.map((a) => h("button", { class: `br-btn${a.primary ? " primary" : ""}`, onclick: a.onClick }, a.label)),
    );
  }

  // ---------------------------------------------------------------------------
  // Cursor, highlight and scrolling

  setActive(id: string | undefined): void {
    if (this.activeId === id) return;
    if (this.activeId) this.byId.get(this.activeId)?.classList.remove("active");
    this.activeId = id;
    if (id) this.byId.get(id)?.classList.add("active");
  }

  setSelected(id: string | undefined): void {
    if (this.selectedId) this.byId.get(this.selectedId)?.classList.remove("selected");
    this.selectedId = id;
    if (id) this.byId.get(id)?.classList.add("selected");
  }

  get userScrolledRecently(): boolean {
    return Date.now() - this.lastUserScroll < USER_SCROLL_GRACE_MS;
  }

  /** Puts a paragraph near the top of the reading area (used for restore / jumps). */
  scrollToParagraph(id: string): void {
    if (!this.byId.has(id)) return;
    this.anchor = { id, since: Date.now() };
    this.realignAnchor();
    // Images above may still change height while loading; re-align unless the user took over.
    for (const delay of [250, 800, 1600]) setTimeout(() => this.realignAnchor(), delay);
  }

  /**
   * Re-applies the pending anchor. Also runs when content is appended: on a
   * short page the paragraph can only reach the top once more text is below.
   */
  private realignAnchor(): void {
    const a = this.anchor;
    if (!a) return;
    const el = this.byId.get(a.id);
    if (!el || this.lastUserScroll >= a.since || Date.now() - a.since > 60_000) {
      this.anchor = undefined;
      return;
    }
    const top = el.getBoundingClientRect().top - this.scrollEl.getBoundingClientRect().top;
    this.scrollEl.scrollTop += top - 12;
    this.lastReportedTop = a.id;
  }

  /** Keeps the spoken paragraph in view without fighting a user who is scrolling. */
  follow(id: string): void {
    if (this.userScrolledRecently) return;
    // In the background a smooth scroll never runs; revealOnReturn() catches up on return.
    this.bringIntoBand(id, document.hidden ? "instant" : "smooth");
  }

  /**
   * Coming back to the page. While listening, the view could not follow the
   * voice in the background: jump straight to the spoken paragraph. Otherwise
   * the page stays where the reader left it — after pausing they may have read
   * on far past the paused paragraph. Only a cursor that is off screen (the
   * voice moved it on in the background, then was paused from the lock
   * screen) is brought into view.
   */
  revealOnReturn(cursorId: string | undefined, listening: boolean): void {
    if (listening) {
      const target = this.activeId ?? (this.options.library ? cursorId : undefined);
      if (target) this.bringIntoBand(target, "instant");
    } else if (cursorId && !this.isOnScreen(cursorId)) {
      this.bringIntoBand(cursorId, "instant");
    }
  }

  private bringIntoBand(id: string, behavior: ScrollBehavior): void {
    if (this.anchor?.id !== id) this.anchor = undefined;
    const el = this.byId.get(id);
    if (!el || this.root.hidden) return;
    const view = this.scrollEl.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const bandTop = view.top + view.height * 0.1;
    const bandBottom = view.top + view.height * 0.75;
    if (r.top < bandTop || r.bottom > bandBottom) {
      const target = this.scrollEl.scrollTop + (r.top - view.top) - view.height * 0.3;
      this.scrollEl.scrollTo({ top: Math.max(0, target), behavior });
    }
  }

  /** True if any part of the paragraph is inside the reading area. */
  isOnScreen(id: string): boolean {
    const el = this.byId.get(id);
    if (!el || !this.scrollEl) return false;
    const view = this.scrollEl.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return r.bottom > view.top && r.top < view.bottom;
  }

  isRendered(id: string): boolean {
    return this.byId.has(id);
  }

  /** First paragraph whose bottom is below the top edge of the reading area. */
  topVisibleParagraphId(): string | undefined {
    const edge = this.scrollEl.getBoundingClientRect().top + 8;
    let lo = 0;
    let hi = this.paraEls.length - 1;
    let found: HTMLElement | undefined;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.paraEls[mid].getBoundingClientRect().bottom > edge) {
        found = this.paraEls[mid];
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return found?.dataset.id;
  }

  private onScroll(): void {
    if (this.scrollRaf) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = 0;
      if (!this.userScrolledRecently) return;
      this.hideChip();
      const id = this.topVisibleParagraphId();
      if (id && id !== this.lastReportedTop) {
        this.lastReportedTop = id;
        this.cb.onVisibleParagraph(id);
      }
    });
  }

  private onContentClick(ev: Event): void {
    const selection = (this.shadow as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.() ??
      document.getSelection();
    if (selection && !selection.isCollapsed && String(selection).trim()) return;
    const target = (ev.target as Element).closest<HTMLElement>("[data-id]");
    const id = target?.dataset.id;
    if (id) this.cb.onParagraphTap(id);
  }

  showChip(id: string): void {
    this.chipEl.dataset.id = id;
    this.chipEl.hidden = false;
    clearTimeout(this.chipTimer);
    this.chipTimer = setTimeout(() => this.hideChip(), 5000);
  }

  hideChip(): void {
    this.chipEl.hidden = true;
    clearTimeout(this.chipTimer);
  }

  // ---------------------------------------------------------------------------
  // Player

  setPlayerState(state: PlayerState, message?: string): void {
    this.playerEl.dataset.state = state;
    const playing = state === "playing" || state === "buffering";
    this.playIcon.replaceChildren(svg(playing ? ICONS.pause : ICONS.play));
    this.playBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
    const fallback: Record<PlayerState, string> = {
      idle: "",
      playing: "",
      paused: "已暂停",
      buffering: "正在加载下一页…",
      error: "朗读出错",
    };
    this.playerStatusEl.textContent = message ?? fallback[state];
  }

  setPlayerMessage(message: string): void {
    this.playerStatusEl.textContent = message;
  }

  setLibraryVersions(versions: ChapterAudioVersion[], hasCues = false): void {
    const jumps = this.playerEl.querySelectorAll<HTMLButtonElement>(".br-player-controls .br-icon-btn");
    const labels = hasCues ? ["上一段", "下一段"] : ["后退 15 秒", "前进 15 秒"];
    jumps.forEach((btn, i) => {
      btn.title = labels[i];
      btn.setAttribute("aria-label", labels[i]);
    });
    this.chipEl.textContent = hasCues ? "▶ 从这里播放" : "▶ 播放本章";
    this.libraryVersions = versions;
    if (this.libraryPicker) {
      this.libraryPicker.hidden = !this.settings.libraryVersion && versions.length < 2;
      this.libraryPicker.replaceChildren(h("span", {}, "版本"), this.versionSelect());
    }
    this.renderSheetIfOpen();
  }

  private versionSelect(): HTMLSelectElement {
    const picker = h("select", { "aria-label": "播放版本" });
    picker.append(h("option", { value: "" }, "各章默认版"));
    for (const v of this.libraryVersions) picker.append(h("option", { value: v.id }, v.label + (v.isDefault ? "（本章默认）" : "")));
    const selected = this.settings.libraryVersion;
    if (selected && !this.libraryVersions.some(v => v.id === selected)) picker.append(h("option", { value: selected }, "所选版本（本章缺少）"));
    picker.value = selected ?? "";
    picker.addEventListener("change", () => this.update({ libraryVersion: picker.value || undefined }));
    return picker;
  }

  setLibraryTrack(track?: TrackPosition): void {
    if (!this.librarySeek) return;
    this.librarySeek.hidden = !track;
    if (!track) return;
    this.librarySeek.max = String(track.duration);
    if (!this.librarySeek.matches(":active")) this.librarySeek.value = String(track.position);
  }

  setVoices(voices: VoiceInfo[]): void {
    this.voices = voices;
    this.renderSheetIfOpen();
  }

  setCloudState(provider: CloudProvider, state: Partial<CloudState>): void {
    const cur = this.cloud[provider];
    const voices = state.voices && !state.voices.length ? PRESET_VOICES[provider] : state.voices;
    this.cloud[provider] = { ...cur, ...state, voices: voices ?? cur.voices };
    this.renderSheetIfOpen();
  }

  // ---------------------------------------------------------------------------
  // Table of contents

  openToc(state: TocState): void {
    this.closeSheet();
    this.closeToc();
    this.tocEl = h("div");
    this.root.append(this.tocEl);
    this.tocState = state;
    this.renderToc(true);
  }

  updateToc(state: TocState): void {
    this.tocState = state;
    if (this.tocEl) this.renderToc(false);
  }

  closeToc(): void {
    this.tocEl?.remove();
    this.tocEl = undefined;
  }

  get tocOpen(): boolean {
    return !!this.tocEl;
  }

  private renderToc(first: boolean): void {
    const st = this.tocState;
    if (!this.tocEl || !st) return;
    const oldList = this.tocEl.querySelector(".br-toc-list");
    const keepScroll = !first && oldList ? oldList.scrollTop : undefined;
    const close = () => this.closeToc();
    const act = (fn: () => void) => () => (close(), fn());

    const pageInfo =
      st.pageIndex === undefined
        ? ""
        : st.pageCount
          ? `第 ${st.pageIndex + 1} / ${st.pageCount} 页`
          : `第 ${st.pageIndex + 1} 页`;
    const step = (label: string, s: TocStep) => h("button", { onclick: act(() => this.cb.onTocStep(s)) }, label);

    let pageRow: HTMLElement | null = null;
    if (st.pageCount && st.pageCount > 1 && st.pageIndex !== undefined) {
      const select = h("select", { "aria-label": "跳到本章第几页" });
      for (let i = 0; i < st.pageCount; i++) select.append(h("option", { value: String(i) }, `第 ${i + 1} 页`));
      select.value = String(st.pageIndex);
      select.addEventListener("change", () => {
        const i = Number(select.value);
        close();
        this.cb.onTocPage(i);
      });
      pageRow = h("div", { class: "br-row" }, h("span", {}, "本章分页"), select);
    }

    const list = h("div", { class: "br-toc-list" });
    let current: HTMLElement | undefined;
    if (st.catalog) {
      for (const vol of st.catalog.volumes) {
        if (vol.title || vol.cover) {
          list.append(
            h(
              "div",
              { class: "br-toc-vol" },
              vol.cover ? h("img", { class: "br-toc-vol-cover", src: vol.cover, alt: "", loading: "lazy" }) : null,
              h("span", {}, vol.title),
            ),
          );
        }
        for (const ch of vol.chapters) {
          const isCurrent = !!ch.chapterId && ch.chapterId === st.chapterId;
          const btn = h(
            "button",
            {
              class: `br-toc-ch${ch.url ? "" : " no-link"}`,
              "aria-current": isCurrent ? "true" : "false",
              onclick: act(() => this.cb.onTocChapter(ch)),
            },
            ch.title,
          );
          if (isCurrent) current = btn;
          list.append(btn);
        }
      }
    } else if (st.loading) {
      list.append(h("div", { class: "br-toc-msg" }, "正在加载目录…"));
    } else {
      list.append(
        h("div", { class: "br-toc-msg" }, st.error ? `目录加载失败：${st.error}` : "暂无目录"),
        h("div", { class: "br-toc-msg" }, h("button", { class: "br-btn", onclick: () => this.cb.onTocRetry() }, "重试")),
      );
    }

    const sheet = h(
      "div",
      { class: "br-sheet br-toc", role: "dialog", "aria-label": "目录" },
      h("h3", {}, "目录"),
      h(
        "div",
        { class: "br-toc-current" },
        h("div", { class: "br-toc-current-title" }, st.chapterTitle || "当前章节"),
        pageInfo ? h("div", { class: "br-toc-current-page" }, pageInfo) : null,
      ),
      h(
        "div",
        { class: "br-seg br-toc-steps" },
        step("上一章", "prev-chapter"),
        step("上一页", "prev-page"),
        step("下一页", "next-page"),
        step("下一章", "next-chapter"),
      ),
      pageRow,
      list,
      h("div", { class: "br-sheet-actions" }, h("button", { class: "br-btn primary", onclick: close }, "关闭")),
    );
    this.tocEl.replaceChildren(h("div", { class: "br-sheet-backdrop", onclick: close }), sheet);
    if (keepScroll !== undefined) list.scrollTop = keepScroll;
    else if (current) {
      const target = current;
      requestAnimationFrame(() => {
        list.scrollTop = Math.max(0, target.offsetTop - list.offsetTop - list.clientHeight / 2 + target.offsetHeight / 2);
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Settings

  applySettings(s: Settings): void {
    this.settings = s;
    this.root.style.setProperty("--font-size", `${s.fontSize}px`);
    this.root.style.setProperty("--line-height", String(s.lineHeight));
    this.root.dataset.font = s.fontFamily;
    this.rateSelect.value = String(s.rate);
    if (this.rateSelect.value !== String(s.rate)) {
      this.rateSelect.append(h("option", { value: String(s.rate) }, formatRate(s.rate)));
      this.rateSelect.value = String(s.rate);
    }
    this.rateLabel.textContent = formatRate(s.rate);
    this.applyTheme();
  }

  private applyTheme(): void {
    const t: Theme = this.settings.theme;
    this.root.dataset.theme = t === "system" ? (this.systemDark?.matches ? "dark" : "light") : t;
    this.paintChrome();
  }

  private update(patch: Partial<Settings>): void {
    const next = { ...this.settings, ...patch };
    this.applySettings(next);
    this.cb.onSettings(next);
    this.renderSheetIfOpen();
  }

  private openSheet(): void {
    this.closeSheet();
    this.closeToc();
    this.sheetEl = h("div");
    this.root.append(this.sheetEl);
    this.renderSheet();
  }

  private closeSheet(): void {
    if (!this.sheetEl) return;
    this.sheetEl.remove();
    this.sheetEl = undefined;
    // While the sheet covered the bars Safari kept their old colour; a theme
    // picked in it shows only now.
    this.resampleTint();
  }

  private renderSheetIfOpen(): void {
    if (this.sheetEl) this.renderSheet();
  }

  private renderSheet(): void {
    if (!this.sheetEl) return;
    const s = this.settings;
    const row = (label: string, control: Node) => h("div", { class: "br-row" }, h("span", {}, label), control);

    const voiceSelect = h("select", { "aria-label": "声音" });
    voiceSelect.append(h("option", { value: "" }, "自动（中文）"));
    for (const v of this.voices) {
      voiceSelect.append(h("option", { value: v.voiceURI }, `${v.name} · ${v.lang}`));
    }
    voiceSelect.value = s.voiceURI ?? "";
    voiceSelect.addEventListener("change", () => {
      const uri = voiceSelect.value || undefined;
      this.update({ voiceURI: uri });
      this.cb.onVoice(uri);
    });

    const engineRows = this.options.library ? [row("播放版本", this.versionSelect())] : s.ttsEngine === "system" ? [row("声音", voiceSelect)] : this.renderCloudRows(s.ttsEngine, row);

    const close = () => this.closeSheet();
    const sheet = h(
      "div",
      { class: "br-sheet", role: "dialog", "aria-label": "阅读设置" },
      h("h3", {}, "阅读设置"),
      row(
        "字号",
        h(
          "div",
          { class: "br-seg" },
          h("button", { onclick: () => this.update({ fontSize: Math.max(FONT_SIZE_RANGE.min, s.fontSize - 1) }) }, "A−"),
          h("button", { "aria-pressed": "false" }, String(s.fontSize)),
          h("button", { onclick: () => this.update({ fontSize: Math.min(FONT_SIZE_RANGE.max, s.fontSize + 1) }) }, "A+"),
        ),
      ),
      row(
        "行距",
        seg(
          LINE_HEIGHT_OPTIONS.map((v) => [v, String(v)] as [number, string]),
          s.lineHeight,
          (v) => this.update({ lineHeight: v }),
        ),
      ),
      row(
        "字体",
        seg<Settings["fontFamily"]>(
          [
            ["sans", "黑体"],
            ["serif", "宋体"],
          ],
          s.fontFamily,
          (v) => this.update({ fontFamily: v }),
        ),
      ),
      row(
        "主题",
        seg<Theme>(
          [
            ["system", "自动"],
            ["light", "浅色"],
            ["sepia", "护眼"],
            ["dark", "深色"],
          ],
          s.theme,
          (v) => this.update({ theme: v }),
        ),
      ),
      !this.options.library && row(
        "朗读",
        seg<Settings["ttsEngine"]>(
          (
            [
              ["system", "系统"],
              ["azure", "Azure"],
              ["google", "Google"],
              ["gemini", "Gemini"],
              ["fish", "Fish"],
            ] as [TtsEngine, string][]
          ).filter(([e]) => !this.options.engines || this.options.engines.includes(e)),
          s.ttsEngine,
          (v) => this.update({ ttsEngine: v }),
        ),
      ),
      ...engineRows,
      h(
        "div",
        { class: "br-sheet-actions" },
        h("button", { class: "br-btn", onclick: () => (close(), this.cb.onRestartChapter()) }, "从本章开头阅读"),
        h("button", { class: "br-btn", onclick: () => (close(), this.cb.onOpenOriginal()) }, "打开当前页原网页"),
        h("button", { class: "br-btn", onclick: () => this.cb.onCopyDiagnostics() }, "复制诊断信息"),
        h("button", { class: "br-btn", onclick: () => (close(), this.cb.onExit()) }, this.options.exitLabel ?? "退出阅读模式"),
        h("button", { class: "br-btn primary", onclick: close }, "完成"),
      ),
      h("div", { class: "br-version" }, `Bili Reader v${this.version}`),
    );
    this.sheetEl.replaceChildren(h("div", { class: "br-sheet-backdrop", onclick: close }), sheet);
  }

  private keyInput(provider: CloudProvider, name: string, keyHint: string, keySet: boolean): HTMLElement {
    const input = h("input", {
      type: "password",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      placeholder: keySet ? "已保存（输入新密钥以替换）" : keyHint,
      "aria-label": `${name} 密钥`,
    });
    input.addEventListener("change", () => {
      const v = input.value.trim();
      if (v) this.cb.onCloudKey(provider, v);
    });
    return input;
  }

  private renderCloudRows(provider: CloudProvider, row: (label: string, control: Node) => HTMLElement): HTMLElement[] {
    const s = this.settings;
    const st = this.cloud[provider];
    const { name, keyHint } = CLOUD_LABELS[provider];
    const managed = !!this.options.managedKeys?.includes(provider);
    const keyInput: HTMLElement = managed
      ? h("span", { class: "br-managed" }, "在服务器设置中管理")
      : this.keyInput(provider, name, keyHint, st.keySet);

    const regionInput = h("input", {
      type: "text",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      value: s.azureRegion,
      placeholder: "eastasia",
      "aria-label": "Azure 区域",
    });
    regionInput.addEventListener("change", () => {
      const v = regionInput.value.trim().toLowerCase();
      if (v && v !== s.azureRegion) this.update({ azureRegion: v });
    });

    const current = { azure: s.azureVoice, google: s.googleVoice, gemini: s.geminiVoice, fish: s.fishVoice }[provider];
    const voiceSelect = h("select", { "aria-label": `${name} 声音` });
    const voices = st.voices.some((v) => v.shortName === current)
      ? st.voices
      : [{ shortName: current, label: current, locale: "" }, ...st.voices];
    for (const v of voices) voiceSelect.append(h("option", { value: v.shortName }, v.label));
    voiceSelect.value = current;
    voiceSelect.addEventListener("change", () =>
      this.update({ [`${provider}Voice`]: voiceSelect.value } as Partial<Settings>),
    );

    const actions = h(
      "div",
      { class: "br-seg" },
      h("button", { onclick: () => this.cb.onCloudTest(provider) }, "试听"),
      st.fallback ? h("button", { onclick: () => this.cb.onCloudRetry(provider) }, `立即重试 ${name}`) : null,
      st.keySet && !managed ? h("button", { onclick: () => this.cb.onCloudKey(provider, "") }, "清除密钥") : null,
      (provider === "gemini" || provider === "fish") && !managed
        ? h("button", { onclick: () => this.cb.onClearCache(provider) }, "清除缓存")
        : null,
    );
    const note = h("div", { class: "br-note" }, st.status ? `${st.status}\n${st.usage}` : st.usage);

    const aheadRow = (value: number, key: "geminiAhead" | "fishAhead") =>
      row(
        "提前生成",
        seg(
          PAGE_AHEAD_OPTIONS.map((n) => [n, `${n} 页`] as [number, string]),
          value,
          (v) => this.update({ [key]: v } as Partial<Settings>),
        ),
      );

    if (provider === "fish") {
      const models = FISH_MODELS.some(([id]) => id === s.fishModel) ? FISH_MODELS : [[s.fishModel, s.fishModel], ...FISH_MODELS];
      const modelSelect = h("select", { "aria-label": "Fish Audio 模型" });
      for (const [id, label] of models) modelSelect.append(h("option", { value: id }, label));
      modelSelect.value = s.fishModel;
      modelSelect.addEventListener("change", () => this.update({ fishModel: modelSelect.value }));
      const idInput = h("input", {
        type: "text",
        autocomplete: "off",
        autocapitalize: "off",
        spellcheck: "false",
        value: s.fishVoice,
        placeholder: "粘贴 fish.audio 声音链接或 ID",
        "aria-label": "Fish Audio 声音 ID",
      });
      idInput.addEventListener("change", () => {
        const v = idInput.value.trim();
        const id = v ? parseFishVoice(v) : "";
        if (id === undefined) idInput.value = s.fishVoice;
        else this.update({ fishVoice: id });
      });
      return [
        row("密钥", keyInput),
        row("模型", modelSelect),
        row("声音", voiceSelect),
        row("声音 ID", idInput),
        aheadRow(s.fishAhead, "fishAhead"),
        row("", actions),
        note,
      ];
    }

    if (provider === "gemini") {
      const models = (st.models ?? GEMINI_PRESET_MODELS).includes(s.geminiModel)
        ? (st.models ?? GEMINI_PRESET_MODELS)
        : [s.geminiModel, ...(st.models ?? GEMINI_PRESET_MODELS)];
      const modelSelect = h("select", { "aria-label": "Gemini 模型" });
      for (const m of models) modelSelect.append(h("option", { value: m }, m));
      modelSelect.value = s.geminiModel;
      modelSelect.addEventListener("change", () => this.update({ geminiModel: modelSelect.value }));
      const styleInput = h("input", {
        type: "text",
        autocomplete: "off",
        value: s.geminiStyle,
        placeholder: GEMINI_DEFAULT_STYLE,
        "aria-label": "朗读风格",
      });
      styleInput.addEventListener("change", () => this.update({ geminiStyle: styleInput.value.trim() }));
      return [
        row("密钥", keyInput),
        row("模型", modelSelect),
        row("声音", voiceSelect),
        row("风格", styleInput),
        aheadRow(s.geminiAhead, "geminiAhead"),
        row("", actions),
        note,
      ];
    }

    return [
      row("密钥", keyInput),
      provider === "azure" ? row("区域", regionInput) : null,
      row("声音", voiceSelect),
      row(
        "预缓冲",
        h(
          "div",
          { class: "br-seg" },
          ...[1, 3, 5, 8].map((n) =>
            h(
              "button",
              { "aria-pressed": s.azureBuffer === n ? "true" : "false", onclick: () => this.update({ azureBuffer: n }) },
              `${n} 句`,
            ),
          ),
        ),
      ),
      row("", actions),
      note,
    ].filter((el): el is HTMLElement => !!el);
  }
}

/**
 * Sets a theme-color meta's colour by swapping in a new element: Safari reads
 * theme-color when the meta is inserted, and ignores later edits to its content.
 */
function setThemeColor(el: HTMLMetaElement, color: string): HTMLMetaElement {
  if (el.content === color) return el;
  const next = el.cloneNode() as HTMLMetaElement;
  next.content = color;
  el.replaceWith(next);
  return next;
}
