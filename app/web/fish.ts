const SPEC_URL = "https://docs.fish.audio/api-reference/openapi.json";
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The public TTS engine enum, not /model's catalogue of voices. */
export async function listFishModels(): Promise<string[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(SPEC_URL, {
      credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal: controller.signal,
    });
    if (!response.ok) throw new Error("无法加载 Fish 模型列表");
    const spec: unknown = await response.json();
    const paths = object(spec) && spec.paths;
    const tts = object(paths) && paths["/v1/tts"];
    const post = object(tts) && tts.post;
    const parameters = object(post) && post.parameters;
    const model = Array.isArray(parameters) && parameters.find((p: unknown) => object(p) && p.in === "header" && p.name === "model");
    const schema = object(model) && model.schema;
    const values = object(schema) && schema.enum;
    if (!Array.isArray(values)) throw new Error("Fish 模型列表格式已变更");
    const models = [...new Set(values.filter((v: unknown): v is string => typeof v === "string" && /^[a-z0-9.-]+$/.test(v)))];
    if (!models.length) throw new Error("Fish 模型列表为空");
    return models;
  } finally {
    clearTimeout(timeout);
  }
}

/** Only extracts a voice ID; a pasted URL is never fetched. Empty means the default voice. */
export function fishVoiceId(value: string): string | null {
  const text = value.trim();
  if (!text) return "";
  if (/^[0-9a-f]{32}$/i.test(text)) return text.toLowerCase();
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || !["fish.audio", "www.fish.audio"].includes(url.hostname)) return null;
    return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?m\/([0-9a-f]{32})\/?$/i.exec(url.pathname)?.[1].toLowerCase() ?? null;
  } catch {
    return null;
  }
}
