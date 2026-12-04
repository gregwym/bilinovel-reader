import { h } from "../../../src/utils/dom";
import { GEMINI_PRESET_MODELS, GEMINI_VOICES } from "../../../src/speech/GeminiSpeechEngine";
import type { AzureVoice } from "../../../src/speech/AzureSpeechEngine";
import { bookTemplate } from "../../shared/template";
import type { AppInfo, GenerationSettings, LibraryStats, PageProbe, PageProvider, RescanResult, ServerSettings, ServerSettingsUpdate, SiteFailure } from "../../shared/api";
import { api } from "../api";
import { fishVoiceId, listFishModels } from "../fish";
import { offlineSupported, removeSaved, savedBooks, usage } from "../offline";
import { act, formatBytes, stepper, toast, topbar, type Page } from "../ui";

type Usage = Record<PageProvider, { requests: number; chars: number }>;
type Data = [ServerSettings & { usage: Usage }, LibraryStats, AppInfo];

/** Voice, keys, site access and library storage. */
export function settingsPage(): Page {
  const el = h("div", {}, topbar("设置"));
  const body = h("div");
  el.append(body);
  const PATHS = ["/api/settings", "/api/library/stats", "/api/info"];
  /** What is shown; edited fields aren't redrawn under the user when the server's answer comes. */
  let shown = "";
  let touched = false;
  body.addEventListener("input", () => (touched = true));
  body.addEventListener("pointerdown", () => (touched = true));
  const reload = () => void load().catch((err: Error) => toast(err.message));
  // Drawn at once from the last answers; the server's replace them when they come (unless being edited).
  const kept = PATHS.map((p) => api.cached(p));
  if ((kept[0] as ServerSettings | undefined)?.tts && kept.every((d) => d !== undefined)) {
    shown = JSON.stringify(kept);
    draw(kept as Data);
  }
  void load(false).catch((err: Error) =>
    shown ? toast(err.message) : body.replaceChildren(h("div", { class: "banner error" }, err.message)),
  );

  async function load(redraw = true) {
    const data = (await Promise.all(PATHS.map((p) => api.keep(p)))) as Data;
    const sig = JSON.stringify(data);
    if (!redraw && (sig === shown || touched)) return;
    shown = sig;
    touched = false;
    draw(data);
  }

  function draw([server, stats, info]: Data) {
    body.replaceChildren(
      ...[voiceCard(server), keysCard(server), siteCard(server), libraryCard(server, stats), offlineCard(), aboutCard(info)].filter(
        (el): el is HTMLElement => !!el,
      ),
    );
  }


  async function saveServer(patch: ServerSettingsUpdate, message = "已保存") {
    await api.put("/api/settings", patch);
    toast(message);
  }

  // ---------------------------------------------------------------- voice

  function voiceCard(server: ServerSettings): HTMLElement {
    const draft = { ...server.tts };
    let current = draft.provider;
    const seg = h("div", { class: "segmented" });
    const fields = h("div");
    const missingKey = h("div", { class: "banner", style: "margin-top:12px" }, "还没有设置这个服务的密钥（见下方）");
    const readFields = () => {
      for (const key of ["fishVoice", "fishModel", "geminiVoice", "geminiModel", "geminiStyle"] as const) {
        const input = fields.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[name=${key}]`);
        if (!input) continue;
        const value = key === "fishVoice" ? fishVoiceId(input.value) : input.value.trim();
        if (value === null) {
          input.setCustomValidity("请输入 32 位十六进制声音 ID 或 Fish Audio 声音详情页链接。");
          input.reportValidity();
          return false;
        }
        draft[key] = value;
      }
      return true;
    };
    const draw = () => {
      seg.replaceChildren(
        ...(["fish", "gemini"] as const).map((p) =>
          h(
            "button",
            {
              type: "button",
              class: p === current ? "on" : "",
              onclick: () => {
                if (p === current || !readFields()) return;
                current = p;
                draw();
              },
            },
            p === "fish" ? "Fish Audio" : "Gemini",
          ),
        ),
      );
      missingKey.hidden = !!server.keys[current];
      fields.replaceChildren(...(current === "fish" ? fishFields(draft) : geminiFields(draft)));
    };
    draw();
    const save = h("button", { class: "btn primary" }, "保存生成设置");
    save.addEventListener("click", () =>
      void act(save, async () => {
        if (!readFields()) return;
        await saveServer({ tts: { ...draft, provider: current } }, "已保存，新提交的任务将使用此设置");
        reload();
      }),
    );
    return h(
      "section",
      { class: "card" },
      h("h2", {}, "语音生成"),
      h("p", { class: "hint", style: "margin-top:-6px" }, "选择以后生成章节音频时使用的服务和声音。"),
      seg,
      fields,
      h("div", { class: "actions" }, save),
      missingKey,
    );
  }

  function select(name: string, value: string, options: [string, string][]): HTMLSelectElement {
    const el = h("select", { class: "select", name });
    const known = options.some(([v]) => v === value);
    for (const [v, label] of known || !value ? options : [[value, value] as [string, string], ...options]) {
      const opt = h("option", { value: v }, label);
      opt.selected = v === value;
      el.append(opt);
    }
    return el;
  }

  /** Gemini voices with the existing sample playback control. */
  function geminiVoiceSelect(value: string): HTMLElement {
    const build = (voices: AzureVoice[], current: string) => {
      const el = select("geminiVoice", current, voices.map(v => [v.shortName, v.label]));
      for (const v of voices) {
        const opt = [...el.options].find((o) => o.value === v.shortName);
        if (opt && v.sample) opt.dataset.sample = v.sample;
      }
      return el;
    };
    let el = build(GEMINI_VOICES, value);
    const listen = h("button", { class: "btn small", type: "button", title: "试听这个声音" }, "试听");
    const wrap = h("div", { class: "voice-field" }, el, listen);
    listen.addEventListener("click", () => {
      const opt = el.selectedOptions[0];
      const form = wrap.closest("section") ?? document;
      const field = (n: string) => form.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[name=${n}]`)?.value ?? "";
      const params = new URLSearchParams({ voice: el.value, model: field("geminiModel"), style: field("geminiStyle") });
      // An official sample when the service has one; otherwise a short line,
      // generated once and then kept in the segment cache.
      const src = opt?.dataset.sample ?? `/api/voices/gemini/preview?${params}`;
      previewVoice(src, listen);
    });
    void api
      .get<AzureVoice[]>("/api/voices/gemini")
      .then((voices) => {
        if (!voices.length) return;
        const next = build(voices, el.value);
        el.replaceWith(next);
        el = next;
      })
      .catch(() => undefined);
    return wrap;
  }

  function geminiFields(s: GenerationSettings): HTMLElement[] {
    return [
      h("label", { class: "field" }, h("span", {}, "模型"), select("geminiModel", s.geminiModel, GEMINI_PRESET_MODELS.map((m) => [m, m]))),
      h("label", { class: "field" }, h("span", {}, "声音"), geminiVoiceSelect(s.geminiVoice)),
      h(
        "label",
        { class: "field" },
        h("span", {}, "朗读要求"),
        Object.assign(h("textarea", { class: "textarea", name: "geminiStyle", rows: 3 }), { value: s.geminiStyle }),
      ),
    ];
  }

  function fishFields(s: GenerationSettings): HTMLElement[] {
    const model = select("fishModel", s.fishModel, [[s.fishModel, s.fishModel]]);
    const status = h("small", { class: "hint", role: "status" }, "正在加载官方模型列表…");
    void listFishModels().then(models => {
      for (const id of models) if (id !== s.fishModel) model.append(h("option", { value: id }, id));
      status.hidden = true;
    }).catch(() => {
      status.textContent = "官方模型列表加载失败，已保留当前模型。";
    });

    const voice = h("input", {
      class: "input", name: "fishVoice", value: s.fishVoice, placeholder: "留空使用模型默认声音",
      autocomplete: "off", autocapitalize: "none", spellcheck: "false",
      "aria-labelledby": "fish-voice-label", "aria-describedby": "fish-voice-name fish-voice-help",
    });
    const name = h("small", { class: "hint", role: "status", id: "fish-voice-name", style: "overflow-wrap:anywhere" });
    let currentId: string | null | undefined;
    async function showName() {
      const id = fishVoiceId(voice.value);
      if (id === currentId) return;
      currentId = id;
      if (!id) {
        name.textContent = id === "" ? "模型默认声音" : "";
        return;
      }
      const path = `/api/voices/fish/${id}`;
      type VoiceDetail = { name: string | null };
      let title = api.cached<VoiceDetail>(path)?.name;
      if (!title) {
        name.textContent = "正在获取声音名称…";
        title = (await api.keep<VoiceDetail>(path).catch(() => undefined))?.name;
      }
      if (currentId === id) name.textContent = title ? `声音：${title}` : "未能获取声音名称，仍可保存此 ID。";
    }
    voice.addEventListener("input", () => {
      voice.setCustomValidity("");
      void showName();
    });
    void showName();
    return [
      h("label", { class: "field" }, h("span", {}, "模型"), model, status),
      h("label", { class: "field" }, h("span", { id: "fish-voice-label" }, "声音 ID 或链接"), voice, name),
      h("p", { class: "hint", id: "fish-voice-help" }, "前往 ",
        h("a", { href: "https://fish.audio/", target: "_blank", rel: "noopener noreferrer", style: "text-decoration:underline" }, "Fish Audio"),
        " 挑选或创建声音，打开声音详情页，复制 32 位声音 ID 或页面链接。"),
    ];
  }

  // ---------------------------------------------------------------- keys

  function keysCard(server: ServerSettings & { usage?: Usage }): HTMLElement {
    const rows = (["fish", "gemini"] as const).map((p) => {
      const input = h("input", {
        class: "input",
        type: "password",
        autocomplete: "off",
        placeholder: server.keys[p] ? "已设置（输入新密钥替换，留空不变）" : "未设置",
      });
      const save = h("button", { class: "btn small" }, "保存");
      save.addEventListener("click", () =>
        void act(save, async () => {
          await saveServer({ keys: { [p]: input.value } }, input.value ? "密钥已保存" : "密钥已清除");
          reload();
        }),
      );
      const u = server.usage?.[p];
      return h(
        "div",
        { class: "field" },
        h("span", {}, `${p === "fish" ? "Fish Audio" : "Gemini"} 密钥`, server.keys[p] ? " ✓" : ""),
        h("div", { style: "display:flex;gap:8px" }, input, save),
        u ? h("div", { class: "hint", style: "margin-top:4px" }, `今日：${u.requests} 次请求 · ${u.chars.toLocaleString()} 字`) : null,
      );
    });
    return h(
      "section",
      { class: "card" },
      h("h2", {}, "密钥"),
      h("p", { class: "hint", style: "margin-top:-6px" }, "密钥只保存在服务器上，浏览器不会拿到。也可以用环境变量 FISH_API_KEY / GEMINI_API_KEY 设置。"),
      ...rows,
    );
  }

  // ---------------------------------------------------------------- site

  function siteCard(server: ServerSettings): HTMLElement {
    const origin = h("input", { class: "input", value: server.siteOrigin });
    const cookie = h("input", { class: "input", value: server.cookie, placeholder: "cf_clearance=…" });
    const ua = h("input", { class: "input", value: server.userAgent });
    const fs = h("input", { class: "input", value: server.flaresolverrUrl, placeholder: "http://flaresolverr:8191" });
    const interval = h("input", { class: "input", type: "number", min: 500, max: 60000, step: 100, value: server.requestIntervalMs });
    const save = h("button", { class: "btn primary" }, "保存");
    save.addEventListener("click", () =>
      void act(save, async () => {
        await saveServer({
          siteOrigin: origin.value,
          cookie: cookie.value,
          userAgent: ua.value,
          flaresolverrUrl: fs.value,
          requestIntervalMs: Number(interval.value),
        });
        reload();
      }),
    );
    const result = h("div", { class: "hint mono", style: "margin-top:10px" });
    const test = h("button", { class: "btn" }, "测试连接");
    test.addEventListener("click", () =>
      void act(test, async () => {
        result.textContent = "连接中…";
        const r = await api.post<{ ok: boolean; ms: number; status?: number; challenge?: boolean; error?: string }>("/api/site/test");
        result.style.color = r.ok ? "var(--ok)" : "var(--danger)";
        result.textContent = r.ok
          ? `✓ 连接正常（${r.ms} ms）`
          : `✗ ${r.challenge ? "遇到人机验证" : "连接失败"}（${r.ms} ms）：${r.error ?? ""}`;
      }),
    );
    return h(
      "section",
      { class: "card" },
      h("h2", {}, "网站访问"),
      h("label", { class: "field" }, h("span", {}, "网站地址"), origin),
      h("label", { class: "field" }, h("span", {}, "请求间隔（毫秒）"), interval),
      h(
        "label",
        { class: "field" },
        h("span", {}, "Cookie（遇到人机验证时，从浏览器复制 cf_clearance；User-Agent 须与该浏览器一致）"),
        cookie,
      ),
      h("label", { class: "field" }, h("span", {}, "User-Agent"), ua),
      h("label", { class: "field" }, h("span", {}, "FlareSolverr 地址（可选，自动通过人机验证）"), fs),
      h("div", { class: "actions" }, save, test),
      result,
      pageTest(),
    );
  }

  /** Loads one chapter page the way the server does, and lists recent pages the site did not deliver. */
  function pageTest(): HTMLElement {
    const url = h("input", { class: "input mono", placeholder: "/novel/5370/288458.html" });
    const out = h("div", { class: "hint mono", style: "margin-top:10px;white-space:pre-wrap" });
    const recent = h("div", { class: "hint mono", style: "margin-top:10px;white-space:pre-wrap" });
    const navText = (n?: PageProbe["nav"]) =>
      n ? [n.title && `标题「${n.title}」`, n.prevChapterId && `上一章 ${n.prevChapterId}`, n.nextChapterId && `下一章 ${n.nextChapterId}`].filter(Boolean).join("，") : "";
    const KIND: Record<SiteFailure["kind"], string> = {
      unavailable: "网站返回「内容加载失败」页（站点限制或内容暂不可用，非书库故障）",
      challenge: "遇到人机验证",
      fetch: "无法访问网站",
      parse: "页面结构无法解析",
    };
    const partialText = (n?: number) => (n ? `只返回了开头约 ${n} 字，未当作完整正文保存` : "");
    const showRecent = async () => {
      const { failures } = await api.get<{ failures: SiteFailure[] }>("/api/site/diagnostics");
      recent.textContent = failures.length
        ? "最近失败的页面：\n" +
          failures
            .slice(0, 10)
            .map((f) => `${new Date(f.at).toLocaleString()} ${KIND[f.kind]}\n  ${f.url}${f.status ? ` · HTTP ${f.status}` : ""}` +
              (f.partial ? `\n  ${partialText(f.partial)}` : "") + (f.excerpt ? `\n  网站显示：${f.excerpt.slice(0, 80)}` : "") + (navText(f.nav) ? `\n  页面导航：${navText(f.nav)}` : ""))
            .join("\n")
        : "最近没有失败的页面";
      if (!url.value && failures[0]) url.value = new URL(failures[0].url).pathname;
    };
    const run = h("button", { class: "btn" }, "测试章节页");
    run.addEventListener("click", () =>
      void act(run, async () => {
        out.textContent = "加载中…";
        const r = await api.post<PageProbe>("/api/site/test-page", { url: url.value });
        out.style.color = r.ok ? "var(--ok)" : "var(--danger)";
        out.textContent = r.ok
          ? `✓ 正文正常（${r.ms} ms）：「${r.title}」${r.paragraphs} 段`
          : [`✗ ${KIND[r.kind ?? "fetch"]}（${r.ms} ms）`, r.error, partialText(r.partial), r.excerpt && `网站显示：${r.excerpt}`, navText(r.nav) && `页面导航：${navText(r.nav)}`]
              .filter(Boolean)
              .join("\n");
        await showRecent();
      }),
    );
    void showRecent().catch(() => undefined);
    return h(
      "div",
      { style: "margin-top:16px" },
      h("label", { class: "field" }, h("span", {}, "测试章节页（不保存，查看网站实际返回的内容）"), url),
      h("div", { class: "actions" }, run),
      out,
      recent,
    );
  }

  // ---------------------------------------------------------------- library

  function libraryCard(server: ServerSettings, stats: LibraryStats): HTMLElement {
    const template = h("input", { class: "input mono", value: server.storageTemplate });
    const preview = h("div", { class: "hint mono", style: "margin-top:6px" });
    const showPreview = () => {
      const sample: Record<string, string> = {
        author: "作者",
        book: "书名",
        bookId: "1234",
        volume: "第一卷",
        volumeNo: "01",
        chapter: "第一章 开始",
        chapterNo: "001",
        chapterId: "56789",
      };
      // As the server will store it (an old full template loses its {author}/{book}/ folders).
      const base = `${stats.libraryDir}/作者/书名/${bookTemplate(template.value).replace(/\{(\w+)\}/g, (m, k: string) => sample[k] ?? m)}`;
      preview.textContent = `例：${base}.mp3（正文 ${base.split("/").pop()}.md 和插图在同一文件夹）`;
    };
    template.addEventListener("input", showPreview);
    showPreview();
    let ahead = server.defaultAhead;
    const saveTemplate = h("button", { class: "btn primary" }, "保存并整理文件");
    saveTemplate.addEventListener("click", () =>
      void act(saveTemplate, async () => {
        await api.put("/api/settings", { storageTemplate: template.value, defaultAhead: ahead });
        const r = await api.post<RescanResult>("/api/library/relayout");
        toast(r.moved || r.texts ? `已整理 ${r.moved + r.texts} 个文件` : "已保存");
        reload();
      }),
    );
    const rescan = h("button", { class: "btn small" }, "检查文件");
    rescan.addEventListener("click", () =>
      void act(rescan, async () => {
        const r = await api.post<RescanResult>("/api/library/rescan");
        toast(
          `检查了 ${r.checked} 个音频文件${r.missing ? `，${r.missing} 个缺失（将重新生成）` : "，全部完好"}` +
            (r.texts ? `；写入 ${r.texts} 个正文文件` : ""),
        );
        reload();
      }),
    );
    const clearSegments = h("button", { class: "btn small danger" }, "清空语音片段缓存");
    clearSegments.addEventListener("click", () => {
      if (!confirm("清空后，重新生成章节需要再次请求语音服务。已生成的章节音频不受影响。")) return;
      void act(clearSegments, async () => {
        await api.post("/api/library/clear-segments");
        toast("已清空");
        reload();
      });
    });
    return h(
      "section",
      { class: "card" },
      h("h2", {}, "有声书库"),
      h(
        "div",
        { class: "stats", style: "margin-bottom:12px" },
        h("div", {}, h("b", {}, String(stats.chapterFiles)), h("span", {}, "章节文件")),
        h("div", {}, h("b", {}, formatBytes(stats.libraryBytes)), h("span", {}, "有声书")),
        h("div", {}, h("b", {}, String(stats.textFiles)), h("span", {}, "正文文件")),
        h("div", {}, h("b", {}, formatBytes(stats.segmentBytes + stats.cacheBytes)), h("span", {}, "缓存")),
      ),
      stats.ffmpeg ? null : h("div", { class: "banner error" }, "找不到 ffmpeg，无法生成章节音频。"),
      h(
        "label",
        { class: "field" },
        h(
          "span",
          {},
          "书内文件路径模板（每本书的文件夹固定为「作者/书名」，书的数据也在里面）：{volume} {volumeNo} {chapter} {chapterNo} {chapterId} {book} {author} {bookId}",
        ),
        template,
        preview,
      ),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "新书默认提前生成"), h("div", { class: "hint" }, "跟随阅读进度时，在当前章之后生成的章节数")),
        stepper(ahead, 0, 50, (v) => (ahead = v)),
      ),
      h("div", { class: "actions" }, saveTemplate),
      h("div", { class: "actions" }, rescan, clearSegments),
    );
  }

  /** Chapters saved on this device (see offline.ts). */
  function offlineCard(): HTMLElement | null {
    if (!offlineSupported) return null;
    const books = Object.values(savedBooks());
    const chapters = books.reduce((n, b) => n + Object.keys(b).length, 0);
    const bytes = books.reduce((n, b) => n + Object.values(b).reduce((m, c) => m + c.bytes, 0), 0);
    const total = h("div", { class: "hint" });
    void usage().then((n) => (total.textContent = n ? `本站在本机共占用 ${formatBytes(n)}` : ""));
    const clear = h("button", { class: "btn small danger", disabled: !chapters }, "删除全部本机内容");
    clear.addEventListener("click", () => {
      if (!confirm(`删除本机保存的 ${chapters} 章（${formatBytes(bytes)}）？服务器上的内容不受影响。`)) return;
      void act(clear, async () => {
        await removeSaved();
        toast("已删除");
        reload();
      });
    });
    return h(
      "section",
      { class: "card" },
      h("h2", {}, "离线阅读"),
      h(
        "div",
        { class: "row" },
        h(
          "div",
          { class: "grow" },
          h("div", { class: "label" }, chapters ? `本机已保存 ${books.length} 本书的 ${chapters} 章 · ${formatBytes(bytes)}` : "本机未保存章节"),
          h("div", { class: "hint" }, "在书的页面保存章节；只存在这台设备的这个浏览器（或主屏 App）里"),
          total,
        ),
      ),
      h("div", { class: "actions" }, clear),
    );
  }

  function aboutCard(info: AppInfo): HTMLElement {
    const logout = info.auth
      ? h(
          "button",
          {
            class: "btn small ghost",
            onclick: () => void api.post("/api/logout").then(() => (location.href = "/login")),
          },
          "退出登录",
        )
      : null;
    return h(
      "section",
      { class: "card" },
      h("div", { class: "row" }, h("div", { class: "grow" }, h("div", { class: "label" }, "Bili Reader 有声书库"), h("div", { class: "hint" }, `版本 ${info.version}`)), logout),
    );
  }

  // Kept under its tab: catches up when shown again, unless a field is being edited.
  return { el, resume: () => void load(false).catch(() => undefined) };
}

let previewAudio: HTMLAudioElement | undefined;

/** Plays a voice sample; the button shows while it loads and stops it when pressed again. */
function previewVoice(src: string, button: HTMLButtonElement): void {
  const playing = previewAudio && !previewAudio.paused && previewAudio.dataset.src === src;
  previewAudio?.pause();
  document.querySelectorAll<HTMLButtonElement>(".voice-field .btn").forEach((b) => (b.textContent = "试听"));
  if (playing) return;
  const audio = (previewAudio ??= new Audio());
  audio.dataset.src = src;
  audio.src = src;
  button.textContent = "加载中…";
  audio.onplaying = () => (button.textContent = "停止");
  audio.onended = audio.onpause = () => (button.textContent = "试听");
  audio.onerror = () => {
    button.textContent = "试听";
    toast(src.startsWith("/") ? "试听失败：请检查该服务的密钥" : "无法播放官方样例");
  };
  void audio.play().catch(() => undefined);
}
