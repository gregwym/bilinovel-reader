import { h } from "../../src/utils/dom";
import type { BookDetail, ChapterInfo, ChapterSegments } from "../shared/api";
import { api } from "./api";
import { act, coverArt, download, icon, menu } from "./ui";

/** Inspect or download the stored segments of a published chapter recording. */
export function segmentSheet(book: BookDetail, chapter: ChapterInfo, onPlay: () => void): { close: () => void } {
  const base = `/api/books/${book.id}/chapters/${chapter.chapterId}/segments`;
  const audio = h("audio", { controls: true, preload: "metadata" });
  const status = h("div", { class: "hint" }, "加载中…");
  const list = h("ol", { class: "segments" });
  const picker = h("select", { class: "select", "aria-label": "片段版本" });
  for (const v of chapter.versions ?? []) {
    const opt = h("option", { value: v.id }, v.label + (v.isDefault ? "（本章默认）" : ""));
    opt.selected = v.isDefault;
    picker.append(opt);
  }

  const clearAudio = () => {
    audio.onended = null;
    audio.pause();
    audio.removeAttribute("src");
  };
  const close = () => {
    clearAudio();
    backdrop.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
  const closeBtn = h("button", { class: "icon-btn", "aria-label": "关闭", onclick: close }, icon("close"));
  const sheet = h("div", { class: "sheet", role: "dialog", "aria-label": `${chapter.title} 的语音片段` },
    h("header", {}, h("div", { class: "grow" }, h("b", {}, chapter.title), status), closeBtn),
    picker.options.length > 1 && picker, audio, list);
  const backdrop = h("div", { class: "sheet-backdrop" }, sheet);
  backdrop.addEventListener("click", ev => { if (ev.target === backdrop) close(); });
  document.addEventListener("keydown", onKey);
  document.body.append(backdrop);

  async function load() {
    clearAudio();
    list.replaceChildren();
    status.textContent = "加载中…";
    const selected = picker.value;
    const query = selected ? `?version=${encodeURIComponent(selected)}` : "";
    const data = await api.get<ChapterSegments>(base + query);
    if (!backdrop.isConnected || picker.value !== selected) return;
    status.textContent = data.segments.length ? `${data.segments.length} 个片段` : "此版本没有可用的分段记录";
    const play = (i: number) => {
      if (!data.segments[i]?.ready) return;
      onPlay();
      audio.src = `${base}/${i}/audio${query}`;
      void audio.play().catch(() => { status.textContent = "片段播放失败"; });
      for (const [n, row] of [...list.children].entries()) row.classList.toggle("playing", n === i);
      if ("mediaSession" in navigator && typeof MediaMetadata !== "undefined") {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: `${chapter.title}（${i + 1}）`, artist: book.author, album: book.title, artwork: coverArt(book, chapter),
        });
      }
      audio.onended = () => play(i + 1);
    };
    list.replaceChildren(...data.segments.map((seg, i) => {
      const btn = h("button", { type: "button", class: "icon-btn redo", "aria-label": `下载第 ${i + 1} 段` }, icon("download"));
      menu(btn, () => [
        { label: "语音（MP3）", href: `${base}/${i}/audio${query}`, disabled: !seg.ready },
        { label: "原文（TXT）", run: () => act(btn, () => download(`${base}/${i}/text${query}`)) },
      ]);
      const redo = h("button", { type: "button", class: "icon-btn redo", "aria-label": `重新生成第 ${i + 1} 段` }, icon("stale"));
      redo.addEventListener("click", ev => {
        ev.stopPropagation();
        if (!confirm(`重新生成此版本的第 ${i + 1} 段并更新整章音频？`)) return;
        clearAudio();
        void act(redo, async () => {
          await api.post(`${base}/${i}/regenerate${query}`);
          await load();
        });
      });
      return h("li", { class: seg.ready ? "segment ready" : "segment", onclick: () => play(i) },
        h("span", { class: "no" }, String(i + 1)), h("span", { class: "text" }, seg.text + (seg.chars > seg.text.length ? "…" : "")),
        h("span", { class: "state" }, seg.ready ? icon("play") : "无音频"), btn, seg.ready && redo);
    }));
  }
  const reload = () => void load().catch((err: Error) => { status.textContent = err.message; });
  picker.addEventListener("change", reload);
  reload();
  return { close };
}
