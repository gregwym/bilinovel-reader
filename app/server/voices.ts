import type { BookVoice, BookVoices } from "../shared/api";
import type { BookRow, Library } from "./library";
import type { Tts } from "./tts";

/** Only complete library files are playback versions. Standalone segments remain generation cache. */
export function bookVoices(book: BookRow, tts: Tts, library: Library): BookVoices {
  const current = tts.profileId(tts.profile());
  const voices = new Map<string, BookVoice>();
  const chapters = new Set<string>();
  for (const row of library.chapterAudio(book.id).filter((r) => library.available(r))) {
    const p = tts.parseProfileId(row.profile);
    if (!p) continue;
    const v = voices.get(row.profile) ?? {
      ...p, id: row.profile, label: row.profile.split("|").filter(Boolean).join(" · "),
      current: row.profile === current, switchable: false, chapterFiles: 0,
      segments: 0, bytes: 0, chapters: 0, partial: 0,
    };
    v.chapterFiles++;
    v.chapters++;
    v.bytes += row.bytes;
    voices.set(row.profile, v);
    chapters.add(row.chapter_id);
  }
  return { voices: [...voices.values()], chapters: [...chapters] };
}
