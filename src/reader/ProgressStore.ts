/**
 * Persistence for reading progress and reader settings.
 *
 * Everything goes through the async `KeyValueStore` interface so the
 * localStorage backend can later be swapped for IndexedDB without touching
 * callers.
 */

import { GEMINI_DEFAULT_MODEL, GEMINI_DEFAULT_STYLE, GEMINI_DEFAULT_VOICE } from "../speech/GeminiSpeechEngine";
import { FISH_DEFAULT_MODEL, FISH_VOICE_ID } from "../speech/FishSpeechEngine";
import { PAGE_AHEAD_OPTIONS } from "../speech/PageSpeechEngine";

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export class LocalStorageStore implements KeyValueStore {
  constructor(private readonly storage: Storage | undefined = globalThis.localStorage) {}

  async get(key: string): Promise<string | null> {
    try {
      return this.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    try {
      this.storage?.setItem(key, value);
    } catch {
      /* quota exceeded or storage disabled (private mode): progress is best-effort */
    }
  }
}

export class MemoryStore implements KeyValueStore {
  private readonly data = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
}

export interface ReaderPosition {
  bookId: string;
  chapterId: string;
  /** 0-based site page within the chapter. */
  pageIndex: number;
  /** 0-based paragraph index within that page. */
  paragraphIndex: number;
}

export interface SavedProgress extends Omit<ReaderPosition, "bookId"> {
  bookTitle?: string;
  chapterTitle?: string;
  url?: string;
  /** Start of the paragraph's text, to find it again if paragraph indexes shift. */
  snippet?: string;
  updatedAt: number;
}

const PROGRESS_KEY = "biliReader.progress";
const SETTINGS_KEY = "biliReader.settings";
const MAX_BOOKS = 200;

/** Combines two copies of the progress map, keeping each book's most recent record. */
export function mergeProgress(a: string, b: string): string {
  try {
    const x = JSON.parse(a) as Record<string, SavedProgress>;
    const y = JSON.parse(b) as Record<string, SavedProgress>;
    if (!x || typeof x !== "object") return b;
    if (!y || typeof y !== "object") return a;
    const out = { ...x };
    for (const [id, p] of Object.entries(y)) {
      if (!out[id] || (p?.updatedAt ?? 0) > (out[id]?.updatedAt ?? 0)) out[id] = p;
    }
    return JSON.stringify(out);
  } catch {
    return a;
  }
}

export class ProgressStore {
  constructor(private readonly kv: KeyValueStore = new DurableStore(undefined, undefined, mergeProgress)) {}

  private async readAll(): Promise<Record<string, SavedProgress>> {
    try {
      const raw = await this.kv.get(PROGRESS_KEY);
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      return parsed && typeof parsed === "object" ? (parsed as Record<string, SavedProgress>) : {};
    } catch {
      return {};
    }
  }

  async get(bookId: string): Promise<SavedProgress | undefined> {
    const all = await this.readAll();
    const p = all[bookId];
    if (!p || typeof p.chapterId !== "string") return undefined;
    return p;
  }

  /** Saves and returns the stored record. */
  async save(
    position: ReaderPosition,
    meta: Omit<SavedProgress, keyof ReaderPosition | "updatedAt"> = {},
  ): Promise<SavedProgress> {
    const all = await this.readAll();
    const { bookId, ...rest } = position;
    const record: SavedProgress = { ...rest, ...meta, updatedAt: Date.now() };
    all[bookId] = record;
    // Keep the store bounded: drop the least recently read books.
    const ids = Object.keys(all);
    if (ids.length > MAX_BOOKS) {
      ids
        .sort((a, b) => all[a].updatedAt - all[b].updatedAt)
        .slice(0, ids.length - MAX_BOOKS)
        .forEach((id) => delete all[id]);
    }
    await this.kv.set(PROGRESS_KEY, JSON.stringify(all));
    return record;
  }
}

export type Theme = "system" | "light" | "dark" | "sepia";
export type FontFamily = "sans" | "serif";
export type TtsEngine = "system" | "azure" | "google" | "gemini" | "fish";
export type CloudProvider = Exclude<TtsEngine, "system">;
export const CLOUD_PROVIDERS: CloudProvider[] = ["azure", "google", "gemini", "fish"];
/** Services that generate whole pages ahead (PageSpeechEngine). */
export type PageProvider = "gemini" | "fish";

export interface Settings {
  fontSize: number;
  lineHeight: number;
  theme: Theme;
  fontFamily: FontFamily;
  voiceURI?: string;
  /** A fixed library audio profile. Omitted to follow each chapter's default recording. */
  libraryVersion?: string;
  rate: number;
  ttsEngine: TtsEngine;
  azureRegion: string;
  azureVoice: string;
  googleVoice: string;
  /** Sentences synthesized ahead of playback (Azure and Google). */
  azureBuffer: number;
  geminiModel: string;
  geminiVoice: string;
  /** Reading direction placed before each Gemini request. */
  geminiStyle: string;
  /** Site pages of Gemini audio generated ahead of playback. */
  geminiAhead: number;
  fishModel: string;
  /** Fish Audio voice model id; empty for the model's default voice. */
  fishVoice: string;
  /** Site pages of Fish Audio audio generated ahead of playback. */
  fishAhead: number;
}

export const DEFAULT_SETTINGS: Settings = {
  fontSize: 20,
  lineHeight: 1.8,
  theme: "system",
  fontFamily: "sans",
  rate: 1.0,
  ttsEngine: "system",
  azureRegion: "eastasia",
  azureVoice: "zh-CN-XiaoxiaoNeural",
  googleVoice: "cmn-CN-Chirp3-HD-Aoede",
  azureBuffer: 3,
  geminiModel: GEMINI_DEFAULT_MODEL,
  geminiVoice: GEMINI_DEFAULT_VOICE,
  geminiStyle: GEMINI_DEFAULT_STYLE,
  geminiAhead: 4,
  fishModel: FISH_DEFAULT_MODEL,
  fishVoice: "",
  fishAhead: 4,
};

export const RATE_OPTIONS = [0.75, 0.85, 0.9, 1.0, 1.1, 1.2, 1.35, 1.5];
export const FONT_SIZE_RANGE = { min: 14, max: 32 };
export const LINE_HEIGHT_OPTIONS = [1.5, 1.65, 1.8, 2.0, 2.2];

export class SettingsStore {
  constructor(private readonly kv: KeyValueStore = new LocalStorageStore(), private readonly library = false) {}

  async load(): Promise<Settings> {
    try {
      const raw = await this.kv.get(SETTINGS_KEY);
      const parsed = raw ? (JSON.parse(raw) as Partial<Settings>) : {};
      return sanitizeSettings({ ...DEFAULT_SETTINGS, ...parsed });
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async save(settings: Settings): Promise<void> {
    const safe = sanitizeSettings(settings);
    const { fontSize, lineHeight, theme, fontFamily, rate, libraryVersion } = safe;
    await this.kv.set(SETTINGS_KEY, JSON.stringify(this.library ? { fontSize, lineHeight, theme, fontFamily, rate, libraryVersion } : safe));
  }
}

export function sanitizeSettings(s: Settings): Settings {
  const clamp = (v: number, lo: number, hi: number, d: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
  return {
    fontSize: clamp(s.fontSize, FONT_SIZE_RANGE.min, FONT_SIZE_RANGE.max, DEFAULT_SETTINGS.fontSize),
    lineHeight: clamp(s.lineHeight, 1.2, 3, DEFAULT_SETTINGS.lineHeight),
    theme: (["system", "light", "dark", "sepia"] as const).includes(s.theme) ? s.theme : "system",
    fontFamily: s.fontFamily === "serif" ? "serif" : "sans",
    libraryVersion: typeof s.libraryVersion === "string" && s.libraryVersion ? s.libraryVersion : undefined,
    voiceURI: typeof s.voiceURI === "string" ? s.voiceURI : undefined,
    rate: clamp(s.rate, 0.5, 2, DEFAULT_SETTINGS.rate),
    ttsEngine: CLOUD_PROVIDERS.includes(s.ttsEngine as CloudProvider) ? s.ttsEngine : "system",
    azureRegion:
      typeof s.azureRegion === "string" && /^[a-z0-9]+$/.test(s.azureRegion.trim().toLowerCase())
        ? s.azureRegion.trim().toLowerCase()
        : DEFAULT_SETTINGS.azureRegion,
    azureVoice:
      typeof s.azureVoice === "string" && /^[A-Za-z0-9-]+$/.test(s.azureVoice) ? s.azureVoice : DEFAULT_SETTINGS.azureVoice,
    googleVoice:
      typeof s.googleVoice === "string" && /^[A-Za-z0-9-]+$/.test(s.googleVoice)
        ? s.googleVoice
        : DEFAULT_SETTINGS.googleVoice,
    azureBuffer: Math.round(clamp(s.azureBuffer, 1, 10, DEFAULT_SETTINGS.azureBuffer)),
    geminiModel:
      typeof s.geminiModel === "string" && /^[a-z0-9.-]+$/.test(s.geminiModel) ? s.geminiModel : DEFAULT_SETTINGS.geminiModel,
    geminiVoice:
      typeof s.geminiVoice === "string" && /^[A-Za-z]+$/.test(s.geminiVoice) ? s.geminiVoice : DEFAULT_SETTINGS.geminiVoice,
    geminiStyle: typeof s.geminiStyle === "string" ? s.geminiStyle.slice(0, 300) : DEFAULT_SETTINGS.geminiStyle,
    geminiAhead: PAGE_AHEAD_OPTIONS.includes(s.geminiAhead) ? s.geminiAhead : DEFAULT_SETTINGS.geminiAhead,
    fishModel:
      typeof s.fishModel === "string" && /^[a-z0-9.-]+$/.test(s.fishModel) ? s.fishModel : DEFAULT_SETTINGS.fishModel,
    fishVoice: typeof s.fishVoice === "string" && FISH_VOICE_ID.test(s.fishVoice) ? s.fishVoice : "",
    fishAhead: PAGE_AHEAD_OPTIONS.includes(s.fishAhead) ? s.fishAhead : DEFAULT_SETTINGS.fishAhead,
  };
}

export interface GmStorage {
  getValue?(key: string, defaultValue?: unknown): Promise<unknown>;
  setValue?(key: string, value: unknown): Promise<void>;
}

/**
 * Storage for secrets such as API keys. Prefers the userscript manager's
 * private storage (GM.getValue/GM.setValue), which page scripts cannot read;
 * falls back to localStorage when the manager does not provide it.
 */
export class SecretStore implements KeyValueStore {
  private readonly fallback: KeyValueStore;

  constructor(
    private readonly gm: GmStorage | undefined = (globalThis as { GM?: GmStorage }).GM,
    fallback?: KeyValueStore,
  ) {
    this.fallback = fallback ?? new LocalStorageStore();
  }

  get isPrivate(): boolean {
    return typeof this.gm?.getValue === "function" && typeof this.gm?.setValue === "function";
  }

  async get(key: string): Promise<string | null> {
    if (this.isPrivate) {
      try {
        const v = await this.gm!.getValue!(key, null);
        return typeof v === "string" ? v : null;
      } catch {
        return null;
      }
    }
    return this.fallback.get(key);
  }

  async set(key: string, value: string): Promise<void> {
    if (this.isPrivate) {
      try {
        await this.gm!.setValue!(key, value);
        return;
      } catch {
        /* fall through */
      }
    }
    await this.fallback.set(key, value);
  }
}

export const AZURE_KEY_SECRET = "biliReader.azureKey";
export const GOOGLE_KEY_SECRET = "biliReader.googleKey";
export const GEMINI_KEY_SECRET = "biliReader.geminiKey";
export const FISH_KEY_SECRET = "biliReader.fishKey";

/** GM storage calls go through the userscript manager and can stall (e.g. while Safari is in the background). */
const GM_TIMEOUT_MS = 3000;

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      () => (clearTimeout(t), resolve(fallback)),
    );
  });
}

/**
 * Durable storage for reading progress: the userscript manager's storage
 * survives Safari clearing site data, is shared by all tabs and by
 * bilinovel.net/.com. Every write also goes to localStorage first
 * (synchronous, so it lands even if the page is suspended right after), and
 * reads combine both copies with `merge` (or prefer the manager's copy).
 */
export class DurableStore extends SecretStore {
  private readonly legacy: KeyValueStore;

  constructor(
    gm?: GmStorage,
    legacy: KeyValueStore = new LocalStorageStore(),
    private readonly merge?: (managerValue: string, localValue: string) => string,
  ) {
    super(gm ?? (globalThis as { GM?: GmStorage }).GM, legacy);
    this.legacy = legacy;
  }

  override async get(key: string): Promise<string | null> {
    if (!this.isPrivate) return super.get(key);
    const [managed, local] = await Promise.all([
      withTimeout(super.get(key), GM_TIMEOUT_MS, null),
      this.legacy.get(key),
    ]);
    if (managed !== null && local !== null && this.merge) return this.merge(managed, local);
    return managed ?? local;
  }

  override async set(key: string, value: string): Promise<void> {
    if (!this.isPrivate) return super.set(key, value);
    await this.legacy.set(key, value);
    await withTimeout(super.set(key, value), GM_TIMEOUT_MS, undefined);
  }
}
