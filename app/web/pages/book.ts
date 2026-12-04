import { h } from "../../../src/utils/dom";
import type { BookDetail, BookVoices, ChapterInfo, DownloadResult, GenerateResult, VolumeInfo } from "../../shared/api";
import { api } from "../api";
import { segmentSheet } from "../segments";
import { offlineSupported, onSaveChange, queueSave, removeSaved, savedChapters, savingState, type SavedChapter } from "../offline";
import { navigate } from "../router";
import {
  act,
  cover,
  swap,
  coverArt,
  download,
  formatBytes,
  formatDuration,
  formatTime,
  icon,
  menu,
  openReader,
  poll,
  stepper,
  switchInput,
  type MenuItem,
  toast,
  topbar,
  type Page,
} from "../ui";

const PROVIDER_LABEL: Record<string, string> = { gemini: "Gemini", fish: "Fish Audio" };

/** A book: reading, its chapters' text and audio (downloading, generation and export). */
export function bookPage({ id }: Record<string, string>, onPreview: () => void): Page {
  const el = h("div", {}, topbar("", "/"));
  const body = h("div");
  el.append(body);
  /** Volumes whose M4B was asked for while being packed (downloaded when ready). */
  const wanted = new Set<number>();
  let exportVersion = "";
  let shownExportVersion = "";
  const versionQuery = () => exportVersion ? `?version=${encodeURIComponent(exportVersion)}` : "";
  /** Volumes the user opened (kept across refreshes). */
  const open = new Set<number>();
  let opened = false;
  let player: HTMLElement | undefined;
  let sheet: { close: () => void } | undefined;
  let last = "";
  let shown: BookDetail | undefined;
  /** Audio per voice (slower to compute: fetched on changes, at most every 15 s). */
  let voices: BookVoices | undefined;
  let voicesAt = 0;

  const loadVoices = async () => {
    voicesAt = Date.now();
    const next = await api.keep<BookVoices>(`/api/books/${id}/voices`);
    // Usually the same as the kept answer the page was drawn with: no redraw then.
    const changed = JSON.stringify(next) !== JSON.stringify(voices);
    voices = next;
    if (changed && shown) draw(shown);
  };

  /**
   * The page is drawn anew when the book changes (background work changes it
   * every few seconds): never while it is being scrolled or touched, which
   * replacing it would stop (a phone's scroll then stalls and jumps back).
   */
  let touching = false;
  let scrolledAt = 0;
  let later: ReturnType<typeof setTimeout> | undefined;
  const busy = () => touching || Date.now() - scrolledAt < 500;
  const onScroll = () => (scrolledAt = Date.now());
  const onTouch = (ev: Event) => {
    touching = ev.type === "touchstart";
    scrolledAt = Date.now();
  };
  addEventListener("scroll", onScroll, { passive: true });
  for (const type of ["touchstart", "touchend", "touchcancel"]) addEventListener(type, onTouch, { passive: true });
  const draw = (book: BookDetail) => {
    clearTimeout(later);
    if (busy()) {
      later = setTimeout(() => draw(shown ?? book), 300);
      return;
    }
    swap(body, render(book));
  };

  const load = async (force = false) => {
    const query = versionQuery();
    const next = await api.keep<BookDetail>(`/api/books/${id}${query}`);
    if (query === versionQuery()) {
      const versionChanged = shownExportVersion !== exportVersion;
      shownExportVersion = exportVersion;
      show(next, force || versionChanged);
    }
  };
  const show = (book: BookDetail, force = false) => {
    const sig = JSON.stringify(book);
    if (sig === last && !force) return;
    last = sig;
    shown = book;
    // M4B asked for while being packed: saved once it is ready.
    for (const vi of wanted) {
      const v = book.volumes[vi];
      if (v?.export && !v.export.stale) location.href = `/api/books/${id}/volumes/${vi}/export${versionQuery()}`;
      if (!v || (v.export && !v.export.stale) || v.exportJob?.status === "failed") wanted.delete(vi);
    }
    if (force || Date.now() - voicesAt > 15_000) void loadVoices().catch(() => undefined);
    if (!opened) {
      opened = true;
      const cur = currentVolume(book);
      open.add(cur >= 0 ? cur : 0);
    }
    // Not while another page is shown (this one kept under another tab): the shell sets it when shown.
    if (el.isConnected) document.title = title();
    draw(book);
  };

  const title = () => (shown ? `${shown.title} · Bili Reader` : "Bili Reader");
  const refresh = () => void load(true).catch((err: Error) => toast(err.message));

  const generate = (button: HTMLButtonElement | null, payload: object, what: string) =>
    act(button, async () => {
      const r = await api.post<GenerateResult>(`/api/books/${id}/generate`, payload);
      let queued = r.queued;
      // Chapters the site sent only part of: voiced only when the user says so.
      if (r.incomplete.length && confirm(incompletePrompt(r.incomplete))) {
        const more = await api.post<GenerateResult>(`/api/books/${id}/generate`, {
          mode: "mode" in payload ? payload.mode : undefined,
          chapters: r.incomplete.map((c) => c.chapterId),
          partial: true,
        });
        queued += more.queued;
      }
      if (queued) toast(`已加入 ${queued} 章到生成队列`);
      else if (!r.incomplete.length) toast(`${what}的语音都已生成`);
      refresh();
    });

  /** Queues downloading chapters' text into the library (the counterpart of `generate`). */
  const fetchText = (button: HTMLButtonElement | null, payload: object, what: string) =>
    act(button, async () => {
      const r = await api.post<DownloadResult>(`/api/books/${id}/download`, payload);
      toast(r.queued ? `已加入 ${r.queued} 章到下载队列` : `${what}的原文都已下载`);
      refresh();
    });

  const closePlayer = () => {
    player?.querySelector("audio")?.pause();
    player?.remove();
    player = undefined;
  };
  const closePreviews = () => {
    closePlayer();
    sheet?.close();
    sheet = undefined;
  };

  const play = (book: BookDetail, ch: ChapterInfo, version?: string) => {
    onPreview();
    closePreviews();
    const query = version ? `?version=${encodeURIComponent(version)}` : "";
    const audio = h("audio", { controls: true, autoplay: true, preload: "auto", src: `/api/books/${id}/chapters/${ch.chapterId}/audio${query}` });
    const close = h("button", { class: "icon-btn", "aria-label": "关闭", onclick: closePlayer }, icon("close"));
    player = h(
      "div",
      { class: "player" },
      h("div", { class: "what" }, h("b", {}, ch.title), h("span", { class: "hint" }, book.title), audio),
      close,
    );
    document.body.append(player);
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: ch.title,
        artist: book.author,
        album: book.title,
        artwork: coverArt(book, ch),
      });
    }
  };

  function render(book: BookDetail): Node[] {
    const backdrop = h("div", { class: "backdrop", "data-keep": book.hasCover ? "backdrop" : undefined });
    if (book.hasCover) backdrop.style.backgroundImage = `url("/api/books/${id}/cover")`;
    const readBtn = h(
      "button",
      { class: "btn primary", onclick: () => openReader(book.id, book.position ?? firstChapter(book)) },
      book.position ? "继续阅读" : "开始阅读",
    );
    const refreshBtn = h("button", { class: "btn" }, "刷新目录");
    refreshBtn.addEventListener("click", () =>
      void act(refreshBtn, async () => {
        const res = await api.post<BookDetail>(`/api/books/${id}/refresh`);
        toast(res.loading ? "网站响应较慢，目录在后台继续获取" : "目录已更新");
        refresh();
      }),
    );
    const hero = h(
      "section",
      { class: "hero" },
      backdrop,
      h(
        "div",
        { class: "inner" },
        cover(book),
        h(
          "div",
          {},
          h("h1", {}, book.title),
          h("div", { class: "author" }, book.author || "未知作者"),
          book.position
            ? h("div", { class: "hint", style: "margin-bottom:10px" }, `读到 ${book.position.chapterTitle ?? ""} · ${formatTime(book.position.updatedAt)}`)
            : null,
          h("div", { class: "buttons" }, readBtn, refreshBtn),
        ),
      ),
    );
    const intro = book.intro ? h("p", { class: "intro" }, book.intro) : null;
    intro?.addEventListener("click", () => intro.classList.toggle("open"));
    const status = book.loading
      ? h("div", { class: "banner" }, h("span", { class: "spin" }), "正在从网站获取目录…（网站限速，可能需要一两分钟）")
      : book.loadError
        ? h(
            "div",
            { class: "banner error", role: "alert" },
            h(
              "div",
              { class: "grow" },
              h("b", {}, "目录获取失败"),
              h("div", { class: "mono" }, book.loadError),
              h("div", { class: "hint" }, "可在", h("a", { href: "/settings", "data-link": true }, "设置 → 网站访问"), "中测试连接，然后点“刷新目录”"),
            ),
          )
        : null;
    return [hero, status, intro, textCard(book), audioCard(book), offlineCard(book), ...book.volumes.map((v, vi) => volume(book, v, vi)), dangerZone(book)].filter(
      Boolean,
    ) as Node[];
  }

  /** The text in the library: downloaded from the site like audio is generated. */
  function textCard(book: BookDetail): HTMLElement {
    const chapters = book.volumes.flatMap((v) => v.chapters).filter((c) => c.chapterId);
    const partial = chapters.filter((c) => c.text === "partial").length;
    const allBtn = h("button", { class: "btn small" }, "下载全书");
    allBtn.addEventListener("click", () => {
      if (!confirm(`下载《${book.title}》全部 ${book.chapters} 章的原文到书库？网站限速，章节多时需要较长时间。`)) return;
      void fetchText(allBtn, { all: true }, "全书");
    });
    const nextBtn = h("button", { class: "btn small" }, "从当前起下载 10 章");
    nextBtn.addEventListener("click", () => {
      const from = book.position?.chapterId ?? firstChapter(book)?.chapterId;
      if (from) void fetchText(nextBtn, { from, count: 10 }, "这些章节");
    });
    return h(
      "section",
      { class: "card" },
      h("h2", {}, "原文"),
      h(
        "div",
        { class: "stats" },
        h("div", {}, h("b", {}, `${book.textChapters}/${book.chapters}`), h("span", {}, "已下载章节")),
        h("div", {}, h("b", {}, partial ? String(partial) : "—"), h("span", {}, "不完整")),
        h("div", {}, h("b", {}, book.textBytes ? formatBytes(book.textBytes) : "—"), h("span", {}, "占用空间")),
      ),
      h(
        "div",
        { class: "row" },
        h(
          "div",
          { class: "grow" },
          h("div", { class: "hint" }, "正文和插图存入书库（Markdown，在书的文件夹里）。网站删除本书或服务器数据丢失后，仍可从书库阅读和朗读。可在此下载尚未保存的章节"),
        ),
      ),
      h("div", { class: "actions" }, nextBtn, allBtn),
    );
  }

  function audioCard(book: BookDetail): HTMLElement {
    const duration = book.volumes.flatMap((v) => v.chapters).reduce((s, c) => s + (c.audio === "done" ? (c.duration ?? 0) : 0), 0);
    const voiceName = book.profile && (book.profileLabel ?? `${PROVIDER_LABEL[book.profile.provider]} · ${book.profile.voice || "默认声音"}`);
    const profile = voiceName
      ? h("a", { class: "badge voice", href: "/settings", "data-link": true, title: voiceName }, voiceName)
      : h("a", { class: "badge muted", href: "/settings", "data-link": true }, "未配置语音");
    const allBtn = h("button", { class: "btn small" }, "补齐全书音频");
    allBtn.addEventListener("click", () => {
      if (!confirm(`为《${book.title}》缺少完整音频的章节生成语音？`)) return;
      void generate(allBtn, { all: true }, "全书");
    });
    const another = h("button", { class: "btn small" }, "用当前设置生成另一版");
    another.addEventListener("click", () => {
      if (confirm(`为《${book.title}》补齐当前生成设置对应的版本？`)) void generate(another, { all: true, mode: "current" }, "全书");
    });
    const nextBtn = h("button", { class: "btn small" }, "从当前起补齐 10 章");
    nextBtn.addEventListener("click", () => {
      const from = book.position?.chapterId ?? firstChapter(book)?.chapterId;
      if (from) void generate(nextBtn, { from, count: 10 }, "这些章节");
    });
    return h(
      "section",
      { class: "card" },
      h("h2", {}, "有声书"),
      h(
        "div",
        { class: "stats" },
        h("div", {}, h("b", {}, `${book.audioChapters}/${book.chapters}`), h("span", {}, "已生成章节")),
        h("div", {}, h("b", {}, duration ? formatDuration(duration) : "—"), h("span", {}, "总时长")),
        h("div", {}, h("b", {}, book.audioBytes ? formatBytes(book.audioBytes) : "—"), h("span", {}, "占用空间")),
      ),
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "当前生成设置")),
        profile,
      ),
      voiceRows(),
      h(
        "div",
        { class: "row" },
        h(
          "div",
          { class: "grow" },
          h("div", { class: "label" }, "自动生成"),
          h("div", { class: "hint" }, "跟随阅读进度，在后台生成正在读的章节和之后几章。生成较慢，新加的书默认关闭"),
        ),
        switchInput(book.follow, (follow) => void api.patch(`/api/books/${id}`, { follow }).then(refresh, (e: Error) => toast(e.message))),
      ),
      book.follow
        ? h(
            "div",
            { class: "row" },
            h("div", { class: "grow" }, h("div", { class: "label" }, "提前生成章节数")),
            stepper(book.ahead, 0, 20, (ahead) => void api.patch(`/api/books/${id}`, { ahead }).catch((e: Error) => toast(e.message))),
          )
        : null,
      h("div", { class: "actions" }, nextBtn, allBtn, another),
    );
  }

  /** Chapters saved on this device, to read and listen to without the server. */
  function offlineCard(book: BookDetail): HTMLElement | null {
    if (!offlineSupported) return null;
    const saved = Object.values(savedChapters(id));
    const bytes = saved.reduce((s, c) => s + c.bytes, 0);
    const linked = book.volumes.flatMap((v) => v.chapters).filter((c) => c.chapterId);
    const from = Math.max(0, linked.findIndex((c) => c.chapterId === (book.position?.chapterId ?? firstChapter(book)?.chapterId)));
    const nextBtn = h("button", { class: "btn small" }, "从当前起保存 10 章");
    nextBtn.addEventListener("click", () => saveMany(book, linked.slice(from, from + 10)));
    const delBtn = saved.length ? h("button", { class: "btn small danger" }, "删除本机内容") : null;
    delBtn?.addEventListener("click", () => {
      if (!confirm(`删除本机保存的《${book.title}》${saved.length} 章（${formatBytes(bytes)}）？服务器上的内容不受影响。`)) return;
      void act(delBtn, async () => {
        await removeSaved(id);
        toast("已删除本机内容");
        draw(book);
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
          h("div", { class: "label" }, saved.length ? `本机已保存 ${saved.length} 章 · ${formatBytes(bytes)}` : "本机未保存章节"),
          h("div", { class: "hint" }, "保存原文、插图和完整章节音频。默认保存各章默认版，也可在章节菜单选择其他版本。"),
        ),
      ),
      h("div", { class: "actions" }, nextBtn, delBtn),
    );
  }

  /** Queues saved library resources for offline use. */
  function saveMany(book: BookDetail, chapters: ChapterInfo[], version?: string) {
    const list = chapters.flatMap((c) => (c.chapterId ? [{ id: c.chapterId, title: c.title }] : []));
    if (!list.length) return;
    queueSave(id, book.title, list, version);
    toast(list.length > 1 ? `正在保存 ${list.length} 章到本机，进度见“任务”页` : "正在保存到本机…");
  }

  /** Published recordings grouped by profile, with deletion scoped to that profile. */
  function voiceRows(): HTMLElement | null {
    const list = voices?.voices.filter((v) => v.chapterFiles) ?? [];
    if (!list.length) return null;
    return h(
      "div",
      { class: "voices" },
      h("div", { class: "hint" }, "已保存的完整音频版本"),
      ...list.map((v) => {
        const facts = [
          v.model,
          v.chapterFiles ? `${v.chapterFiles} 章已合成` : "",
          v.bytes ? formatBytes(v.bytes) : "",
        ].filter(Boolean);
        const del = h("button", { class: "btn small danger", type: "button" }, "删除");
        del.addEventListener("click", () => {
          if (!confirm(`删除本书「${v.label}」的全部音频（${facts.slice(1).join("，")}）？`)) return;
          void act(del, async () => {
            const r = await api.del<{ bytes: number }>(`/api/books/${id}/voices/${encodeURIComponent(v.id)}`);
            toast(`已删除 ${formatBytes(r.bytes)}`);
            refresh();
          });
        });
        return h(
          "div",
          { class: v.current ? "voice-item current" : "voice-item" },
          h(
            "div",
            { class: "grow" },
            h("div", { class: "name" }, v.label, v.current ? h("span", { class: "badge ok" }, "当前生成设置") : null),
            h("div", { class: "hint" }, facts.join(" · ")),
          ),
          del,
        );
      }),
    );
  }

  /** How many of a volume's chapters are saved on this device. */
  function offlineBadge(linked: ChapterInfo[]): HTMLElement | null {
    if (!offlineSupported) return null;
    const saved = savedChapters(id);
    const n = linked.filter((c) => c.chapterId && saved[c.chapterId]).length;
    if (!n) return null;
    return h("span", { class: n === linked.length ? "badge ok" : "badge muted", title: `已存本机 ${n}/${linked.length} 章` }, icon("device"), `${n}/${linked.length}`);
  }

  function volume(book: BookDetail, v: VolumeInfo, vi: number): HTMLElement {
    const linked = v.chapters.filter((c) => c.chapterId);
    const done = linked.filter((c) => c.audio === "done").length;
    const texts = linked.filter((c) => c.text === "done").length;
    const isOpen = open.has(vi);
    const header = h(
      "header",
      {},
      h("span", { class: "chev" }, icon("chevron")),
      v.cover ? volumeCover(`/api/books/${id}/volumes/${vi}/cover`) : null,
      h("span", { class: "title" }, v.title),
      offlineBadge(linked),
      done
        ? h("span", { class: done === linked.length ? "badge ok" : "badge", title: `语音已生成 ${done}/${linked.length} 章` }, `🎧 ${done}/${linked.length}`)
        : texts
          ? h("span", { class: texts === linked.length ? "badge ok" : "badge", title: `原文已下载 ${texts}/${linked.length} 章` }, `📄 ${texts}/${linked.length}`)
          : h("span", { class: "count" }, `${linked.length} 章`),
    );
    const section = h("section", { class: isOpen ? "volume open" : "volume" }, header);
    header.addEventListener("click", () => {
      if (open.has(vi)) open.delete(vi);
      else open.add(vi);
      section.replaceWith(volume(book, v, vi));
    });
    if (!isOpen) return section;

    const genBtn = h("button", { class: "btn small" }, "生成本卷");
    genBtn.addEventListener("click", () => void generate(genBtn, { volume: vi }, "本卷"));
    const textBtn = h("button", { class: "btn small" }, "下载本卷原文");
    textBtn.addEventListener("click", () => void fetchText(textBtn, { volume: vi }, "本卷"));
    const tools = h("div", { class: "tools" }, textBtn, genBtn);
    const exp = v.exportJob;
    const packing = exp && (exp.status === "queued" || exp.status === "running");
    const fresh = v.export && !v.export.stale;
    const version = exportVersion;
    const exportUrl = `/api/books/${id}/volumes/${vi}/export${versionQuery()}`;
    const available = new Map(linked.flatMap(c => (c.versions ?? []).map(v => [v.id, v.label] as const)));
    if (available.size > 1 || exportVersion) {
      const picker = h("select", { class: "select", "aria-label": "整卷下载版本" }, h("option", { value: "" }, "下载各章默认版"));
      for (const [id, label] of available) picker.append(h("option", { value: id }, label));
      if (exportVersion && !available.has(exportVersion)) picker.append(h("option", { value: exportVersion }, "所选版本（本卷缺少）"));
      picker.value = exportVersion;
      picker.addEventListener("change", () => {
        wanted.clear();
        exportVersion = picker.value;
        for (const button of el.querySelectorAll<HTMLButtonElement>("[data-export]")) button.disabled = true;
        const requested = exportVersion;
        void load(true).catch((err: Error) => {
          if (requested !== exportVersion) return;
          exportVersion = shownExportVersion;
          if (shown) draw(shown);
          toast(err.message);
        });
      });
      tools.append(picker);
    }
    const missing = linked.filter(c => !c.silent && (exportVersion ? !c.versions?.some(v => v.id === exportVersion) : c.audio !== "done")).length;
    const dl = h("button", { class: fresh ? "btn small primary" : "btn small", type: "button", "data-export": true, disabled: exportVersion !== shownExportVersion }, icon("download"), "下载");
    menu(dl, () => [
      fresh
        ? { label: "语音（M4B）", hint: formatBytes(v.export!.bytes), href: exportUrl }
        : packing
          ? { label: "语音（M4B）", hint: exp.status === "queued" ? "排队打包中…" : `打包中 ${exp.progress}%`, disabled: true }
          : missing > 0 || !linked.length
            ? { label: "语音（M4B）", hint: `所选版本缺少 ${missing} 章`, disabled: true }
            : {
                label: "语音（M4B）",
                hint: "打包后下载",
                run: () =>
                  act(dl, async () => {
                    await api.post(exportUrl);
                    if (version === exportVersion) {
                      wanted.add(vi);
                      toast("正在打包整卷语音，完成后自动下载");
                    }
                    refresh();
                  }),
              },
      { label: "原文（TXT）", hint: "整卷", run: () => saveText(dl, `/api/books/${id}/volumes/${vi}/text`) },
      ...(offlineSupported
        ? [{ label: "保存到本机", hint: `离线阅读 · ${linked.length} 章`, run: () => saveMany(book, linked, exportVersion || undefined) }]
        : []),
    ]);
    tools.append(dl);
    if (packing) tools.append(h("span", { class: "hint" }, exp.status === "queued" ? "M4B 排队打包中…" : `M4B 打包中 ${exp.progress}%`));
    if (exp?.status === "failed") tools.append(h("span", { class: "hint", style: "color:var(--danger)" }, exp.message ?? "打包失败"));
    section.append(tools, h("ol", {}, ...v.chapters.map((c) => chapterRow(book, c))));
    return section;
  }

  function chapterRow(book: BookDetail, c: ChapterInfo): HTMLElement {
    const current = !!c.chapterId && c.chapterId === book.position?.chapterId;
    const cls = ["chapter-row", current ? "current" : "", c.chapterId ? "" : "disabled"].join(" ").trim();
    if (!c.chapterId) return h("li", { class: cls }, h("div", { class: "name" }, c.title, h("div", { class: "sub" }, "暂无链接")));
    const sub: string[] = [];
    if (current) sub.push("正在读");
    if (c.audio === "done" && c.silent) sub.push("仅插图，无语音");
    else if (c.duration) sub.push(formatDuration(c.duration));
    if (c.versions && c.versions.length > 1) sub.push(`${c.versions.length} 个版本`);
    if ((c.audio === "running" || c.audio === "queued" || c.audio === "failed") && c.message) sub.push(c.message);
    if (c.incomplete || c.text === "partial") sub.push("正文不完整（网站只返回了部分）");
    if (c.text === "queued") sub.push("原文排队下载");
    else if (c.text === "running") sub.push(c.textMessage ?? "下载原文中…");
    else if (c.text === "failed") sub.push(`原文下载失败${c.textMessage ? `：${c.textMessage}` : ""}`);
    const name = h(
      "div",
      { class: "name" },
      h("a", { href: `/novel/${book.id}/${c.chapterId}.html`, "data-link": true }, c.title),
      sub.length ? h("div", { class: "sub" }, sub.join(" · ")) : null,
    );
    const segBtn =
      c.audio === "done" && !c.silent
        ? h("button", { class: "state", type: "button", title: "查看已保存版本的语音片段", "aria-label": "语音片段" }, icon("list"))
        : null;
    segBtn?.addEventListener("click", () => {
      closePreviews();
      sheet = segmentSheet(book, c, onPreview);
    });
    // One menu: downloads, saving on this device, then deleting on the server.
    const more = moreButton(c.chapterId);
    const audio = c.audio === "done" && !c.silent;
    menu(more, () => [
      ...(audio ? (c.versions ?? []).map(v => ({
        label: "下载语音（MP3）",
        hint: v.label + (v.isDefault ? " · 默认" : ""),
        href: `/api/books/${id}/chapters/${c.chapterId}/audio?download&version=${encodeURIComponent(v.id)}`,
      })) : [{ label: "下载语音（MP3）", hint: c.silent ? "仅插图" : "尚未生成", disabled: true }]),
      { label: "用当前设置生成另一版", run: () => generate(null, { chapters: [c.chapterId], mode: "current" }, "本章") },
      { label: "下载原文（TXT）", run: () => saveText(more, `/api/books/${id}/chapters/${c.chapterId}/text`) },
      textItem(c),
      ...(offlineSupported ? offlineItems(book, c).map((it, i) => (i ? it : { ...it, divider: true })) : []),
      ...cacheItems(c).map((it, i) => (i ? it : { ...it, divider: true })),
    ]);
    return h("li", { class: cls }, name, segBtn, more, stateButton(book, c));
  }

  /** Download the chapter's text into the library (the counterpart of generating its audio). */
  function textItem(c: ChapterInfo): MenuItem {
    const label = "存入书库";
    switch (c.text) {
      case "done":
        return { label, hint: c.textBytes ? `已存 · ${formatBytes(c.textBytes)}` : "已存", disabled: true };
      case "queued":
      case "running":
        return {
          label: "取消下载原文",
          hint: c.text === "queued" ? "排队中" : (c.textMessage ?? "下载中"),
          run: async () => {
            if (c.textJobId) await api.post(`/api/jobs/${c.textJobId}/cancel`);
            refresh();
          },
        };
      default:
        return { label, hint: c.text === "partial" ? "不完整 · 再次获取" : c.text === "failed" ? "失败 · 重试" : "下载原文", run: () => fetchText(null, { chapters: [c.chapterId] }, "本章") };
    }
  }

  /** Delete this chapter's cached text or its audio on the server (never both at once). */
  function cacheItems(c: ChapterInfo): MenuItem[] {
    const chapterId = c.chapterId!;
    return [
      {
        label: "删除正文缓存",
        hint: c.pages ? `${c.pages} 页${c.incomplete ? " · 不完整" : ""}` : "未缓存",
        disabled: !c.pages,
        run: async () => {
          if (!confirm(`删除《${c.title}》缓存的正文（${c.pages} 页）？可在书库重新下载正文。`)) return;
          await api.del(`/api/books/${id}/chapters/${chapterId}/pages`);
          toast("已删除正文缓存");
          refresh();
        },
      },
      ...(c.versions ?? []).map(v => ({
        label: "删除本章音频",
        hint: v.label + (v.isDefault ? " · 默认" : ""),
        run: async () => {
          if (!confirm(`删除《${c.title}》的「${v.label}」音频？`)) return;
          await api.del(`/api/books/${id}/audio?chapter=${encodeURIComponent(chapterId)}&version=${encodeURIComponent(v.id)}`);
          toast("已删除本章的所选版本");
          refresh();
        },
      })),
    ];
  }

  /** Save a chapter on this device (again, to take newly generated audio), or delete it. */
  function offlineItems(book: BookDetail, c: ChapterInfo): MenuItem[] {
    const chapterId = c.chapterId!;
    const busy = savingState(id, chapterId);
    if (busy) return [{ label: "保存到本机", hint: "fraction" in busy ? `保存中 ${Math.round(busy.fraction * 100)}%` : "排队中", disabled: true }];
    const saved = savedChapters(id)[chapterId];
    const items = [
      { label: saved ? "更新本机内容" : "保存到本机", hint: "本章默认版", run: () => saveMany(book, [c]) },
      ...(c.versions ?? []).filter(v => !v.isDefault).map(v => ({ label: "保存到本机", hint: v.label, run: () => saveMany(book, [c], v.id) })),
    ];
    if (!saved) return items;
    return [
      ...items,
      {
        label: "从本机删除",
        run: async () => {
          await removeSaved(id, [chapterId]);
          toast("已从本机删除");
          if (shown) draw(shown);
        },
      },
    ];
  }

  /** The chapter's menu button (downloads, delete), which also shows whether it is saved on this device (or being saved). */
  function moreButton(chapterId: string): HTMLButtonElement {
    const btn = h("button", { class: "state dl", type: "button", "aria-label": "更多" });
    const busy = offlineSupported ? savingState(id, chapterId) : undefined;
    const saved = offlineSupported ? savedChapters(id)[chapterId] : undefined;
    if (busy && "fraction" in busy) {
      btn.innerHTML = ring(busy.fraction);
      btn.classList.add("saving");
      btn.title = `正在保存到本机 ${Math.round(busy.fraction * 100)}%`;
      return btn;
    }
    btn.append(icon("more"));
    if (busy) {
      btn.append(h("span", { class: "mark queued" }));
      btn.title = "等待保存到本机";
    } else if (saved) {
      const full = Object.keys(saved.recordings ?? {}).length > 0;
      btn.append(full ? h("span", { class: "mark ok" }, icon("tick")) : h("span", { class: "mark partial" }));
      btn.title = `已存本机（${formatBytes(saved.bytes)}，${offlineAudio(saved)}）`;
    } else {
      btn.title = "下载、删除缓存或音频";
    }
    return btn;
  }

  function stateButton(book: BookDetail, c: ChapterInfo): HTMLElement {
    const btn = h("button", { class: `state ${c.audio}`, type: "button" });
    switch (c.audio) {
      case "done":
        if (c.silent) {
          btn.append(icon("image"));
          btn.title = "仅插图";
          btn.disabled = true;
          break;
        }
        btn.append(icon("play"));
        btn.title = "播放";
        if (c.versions && c.versions.length > 1) {
          menu(btn, () => (c.versions ?? []).map(v => ({ label: v.label, hint: v.isDefault ? "本章默认" : "", run: () => play(book, c, v.id) })));
        } else btn.addEventListener("click", () => play(book, c));
        break;
      case "running": {
        const p = (c.progress ?? 0) / 100;
        btn.innerHTML = ring(p);
        btn.title = `生成中 ${c.progress ?? 0}%（点击取消）`;
        btn.addEventListener("click", () => cancel(btn, c));
        break;
      }
      case "queued":
        btn.append(icon("clock"));
        btn.title = "排队中（点击取消）";
        btn.addEventListener("click", () => cancel(btn, c));
        break;
      case "failed":
        btn.append(icon("alert"));
        btn.title = `${c.message ?? "失败"}（点击重试）`;
        btn.addEventListener("click", () => void generate(btn, { chapters: [c.chapterId] }, "本章"));
        break;
      default:
        btn.append(icon("gen"));
        btn.title = "生成语音";
        btn.addEventListener("click", () => void generate(btn, { chapters: [c.chapterId] }, "本章"));
    }
    return btn;
  }

  /** Text downloads may fetch chapters from the (rate-limited) site first. */
  function saveText(btn: HTMLButtonElement, url: string) {
    const slow = setTimeout(() => toast("正在从网站获取原文…"), 800);
    return act(btn, () => download(url)).finally(() => clearTimeout(slow));
  }

  function cancel(btn: HTMLButtonElement, c: ChapterInfo) {
    if (!c.jobId) return;
    void act(btn, async () => {
      await api.post(`/api/jobs/${c.jobId}/cancel`);
      refresh();
    });
  }

  function dangerZone(book: BookDetail): HTMLElement {
    const delAudio = h("button", { class: "btn small danger", disabled: !book.audioBytes }, "删除本书音频");
    delAudio.addEventListener("click", () => {
      if (!confirm("删除本书所有已生成的章节音频和导出文件？（缓存的语音片段保留，重新生成时不会再次请求）")) return;
      void act(delAudio, async () => {
        await api.del(`/api/books/${id}/audio`);
        toast("已删除音频");
        refresh();
      });
    });
    const delBook = h("button", { class: "btn small danger" }, "从书架移除");
    delBook.addEventListener("click", () => {
      if (!confirm(`从书架移除《${book.title}》？已生成的音频也会删除。`)) return;
      void act(delBook, async () => {
        await api.del(`/api/books/${id}`);
        toast("已移除");
        navigate("/", true);
      });
    });
    return h(
      "section",
      { class: "card" },
      h(
        "div",
        { class: "row" },
        h("div", { class: "grow" }, h("div", { class: "label" }, "原网页"), h("div", { class: "hint mono" }, book.sourceUrl)),
        h("a", { class: "btn small", href: book.sourceUrl, target: "_blank", rel: "noopener" }, "打开"),
      ),
      h("div", { class: "actions" }, delAudio, delBook),
    );
  }

  // Drawn at once from the last answers; the server's replace them when they come.
  voices = api.cached<BookVoices>(`/api/books/${id}/voices`);
  const kept = api.cached<BookDetail>(`/api/books/${id}`);
  if (kept) show(kept);
  void load().catch((err: Error) => (kept ? toast(err.message) : body.replaceChildren(h("div", { class: "banner error" }, err.message))));
  const stop = poll(() => load(), 3000, el);
  // Saving on this device: redrawn as it goes (at most once a frame).
  let frame = 0;
  const unsubscribe = onSaveChange(() => {
    if (frame || !shown) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (shown) draw(shown);
    });
  });
  return {
    el,
    resume: () => void load().catch(() => undefined),
    title,
    suspend: closePreviews,
    dispose: () => {
      stop();
      unsubscribe();
      cancelAnimationFrame(frame);
      clearTimeout(later);
      removeEventListener("scroll", onScroll);
      for (const type of ["touchstart", "touchend", "touchcancel"]) removeEventListener(type, onTouch);
      closePreviews();
    },
  };
}

function volumeCover(src: string): HTMLElement {
  return h("img", { class: "vol-cover", src, alt: "", loading: "lazy", "data-keep": src });
}

function firstChapter(book: BookDetail): { chapterId: string; pageIndex: number } | undefined {
  for (const v of book.volumes) for (const c of v.chapters) if (c.chapterId) return { chapterId: c.chapterId, pageIndex: 0 };
  return undefined;
}

function currentVolume(book: BookDetail): number {
  const id = book.position?.chapterId;
  return id ? book.volumes.findIndex((v) => v.chapters.some((c) => c.chapterId === id)) : -1;
}

function ring(fraction: number): string {
  const r = 9;
  const len = 2 * Math.PI * r;
  return `<svg class="ring" viewBox="0 0 22 22"><circle class="track" cx="11" cy="11" r="${r}"/><circle class="bar" cx="11" cy="11" r="${r}" stroke-dasharray="${len}" stroke-dashoffset="${len * (1 - fraction)}"/></svg>`;
}

function offlineAudio(saved: SavedChapter): string {
  const count = Object.keys(saved.recordings ?? {}).length;
  return count ? `${count} 个完整音频版本` : "仅原文";
}

/** Asks before voicing chapters whose text is incomplete. */
export function incompletePrompt(chapters: { title: string }[]): string {
  const names = chapters.slice(0, 5).map((c) => `《${c.title}》`).join("、");
  const which = chapters.length > 5 ? `${names} 等 ${chapters.length} 章` : names;
  return `${which}的正文不完整（网站只返回了部分）。仍要用现有正文生成语音吗？\n\n生成后若网站补全了正文，需要删除本章音频再重新生成。`;
}
