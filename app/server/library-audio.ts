import type { AudioCue, ChapterAudioManifest } from "../shared/api";
import { spokenText } from "../../src/speech/spoken";
import { splitIntoChunks } from "../../src/speech/SpeechPlayer";
import type { Library } from "./library";
import type { SiteSource } from "./site/source";
import type { Tts } from "./tts";

/** Reads existing chapter audio and alignment only. Missing alignment never prevents MP3 playback. */
export async function libraryAudio(library: Library, source: SiteSource, tts: Tts,
  bookId: string, chapterId: string, version?: string): Promise<ChapterAudioManifest> {
  const versions = library.versions(bookId, chapterId);
  const row = library.audio(bookId, chapterId, version);
  const result: ChapterAudioManifest = { chapterId, versions, cues: [], silent: !!row && !row.file };
  if (!row) return result;
  result.selectedVersion = row.profile;
  result.duration = row.duration ?? undefined;
  if (!row.file) return result;
  result.audioUrl = `/api/books/${encodeURIComponent(bookId)}/chapters/${encodeURIComponent(chapterId)}/audio?version=${encodeURIComponent(row.profile)}&v=${row.updated_at}`;
  const profile = tts.parseProfileId(row.profile);
  if (!profile) return result;
  const { pages, complete } = source.cachedChapterPages(bookId, chapterId);
  if (!complete) return result;
  const utterances = new Map(pages.map((page) => [page.pageIndex, page.paragraphs.flatMap((_, index) => {
    const text = spokenText(page.paragraphs, index, page.pageIndex, page.chapterTitle);
    return text ? splitIntoChunks(text, tts.backends[profile.provider].maxChars).map(() => index) : [];
  })]));
  let offset = 0;
  const cues: AudioCue[] = [];
  for (const part of tts.layout(profile.provider, pages)) {
    const segment = tts.stored(profile.provider, tts.keyIn(row.profile, part.texts));
    const seconds = segment && await tts.seconds(segment);
    if (!segment || !seconds || segment.bounds.length !== part.texts.length + 1) return result;
    const indexes = utterances.get(part.pageIndex) ?? [];
    for (let i = 0; i < part.texts.length; i++) {
      const paragraphIndex = indexes[part.first + i];
      if (paragraphIndex === undefined) return result;
      cues.push({ pageIndex: part.pageIndex, paragraphIndex,
        start: offset + seconds * segment.bounds[i], end: offset + seconds * segment.bounds[i + 1] });
    }
    offset += seconds;
  }
  result.cues = cues;
  return result;
}
