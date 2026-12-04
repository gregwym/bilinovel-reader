import type { AudioCue, ChapterAudioManifest } from "../../app/shared/api";
import type { ReaderParagraph } from "../reader/ChapterBuffer";
import type { TrackPosition } from "./PageSpeechEngine";
import type { PlayerState } from "./SpeechPlayer";
import { EarlyPauseRetry } from "./earlyPause";

interface LibraryPlayback {
  cursor(): ReaderParagraph | undefined;
  paragraph(id: string): ReaderParagraph | undefined;
  manifest(chapter: string): ChapterAudioManifest | Promise<ChapterAudioManifest>;
  fixedVersion(): string | undefined;
  nextChapter(chapter: string): Promise<ReaderParagraph | undefined>;
  onChapter(paragraph: ReaderParagraph): void;
  onCue(chapter: string, cue?: AudioCue): void;
  onTrack(position?: TrackPosition): void;
  onState(state: PlayerState, message?: string): void;
}

/** Plays one published file continuously. Cues describe the file, never drive its playback. */
export class LibraryAudioEngine {
  state: PlayerState = "idle";
  currentId?: string;
  private sequence = 0;
  private recording?: ChapterAudioManifest;
  private rate = 1;
  private readonly early = new EarlyPauseRetry();
  private startTime?: number;
  private paragraphStarts: number[] = [];

  constructor(private readonly source: LibraryPlayback, private readonly audio = new Audio()) {
    audio.preload = "metadata";
    audio.ontimeupdate = () => this.position();
    audio.onloadedmetadata = () => {
      this.applyStartTime();
      this.position();
    };
    audio.onpause = () => this.recoverIfStalled();
    audio.onended = () => {
      if (this.state === "playing" && this.recording) void this.advance(this.recording.chapterId, this.sequence);
    };
    audio.onerror = () => {
      if (this.recording) this.fail("音频读取失败，请返回书库检查该版本");
    };
  }

  get isActive(): boolean {
    return this.state === "playing" || this.state === "buffering";
  }

  play(id?: string): void {
    const p = id ? this.source.paragraph(id) : this.source.cursor();
    if (!p) return;
    this.recording = undefined;
    this.startTime = undefined;
    this.audio.pause();
    const sequence = ++this.sequence;
    this.currentId = p.id;
    this.setState("buffering", "正在读取章节音频…");
    void this.start(p, sequence).catch((e: unknown) => {
      if (this.sequence === sequence) this.fail(e instanceof Error ? e.message : "章节音频读取失败");
    });
  }

  private async start(p: ReaderParagraph, sequence: number): Promise<void> {
    const manifest = this.source.manifest(p.chapterId);
    const recording = manifest instanceof Promise ? await manifest : manifest;
    if (sequence !== this.sequence) return;
    if (!recording.audioUrl) {
      if (recording.silent && (!this.source.fixedVersion() || recording.selectedVersion === this.source.fixedVersion())) return this.advance(p.chapterId, sequence);
      return this.fail(this.source.fixedVersion()
        ? "本章缺少所选版本。可选择「各章默认版」后继续播放。"
        : "本章没有完整音频，请返回书库生成。");
    }
    this.recording = recording;
    this.paragraphStarts = recording.cues.flatMap((cue, i, all) => {
      const prev = all[i - 1];
      return !prev || prev.pageIndex !== cue.pageIndex || prev.paragraphIndex !== cue.paragraphIndex ? [cue.start] : [];
    });
    this.audio.src = recording.audioUrl;
    this.audio.defaultPlaybackRate = this.audio.playbackRate = this.rate;
    const cue = recording.cues.find(c => c.pageIndex === p.pageIndex && c.paragraphIndex === p.indexInPage);
    this.startTime = cue?.start;
    if (this.audio.readyState >= 1) this.applyStartTime();
    this.source.onChapter(p);
    this.source.onCue(p.chapterId, cue);
    this.early.started();
    try {
      await this.audio.play();
    } catch (error) {
      if (sequence !== this.sequence) return;
      if (error instanceof Error && error.name === "NotAllowedError") {
        this.setState("paused", "音频已就绪，点击播放");
        return;
      }
      throw error;
    }
    if (sequence === this.sequence) this.setState("playing");
  }

  private async advance(chapter: string, sequence: number): Promise<void> {
    this.setState("buffering", "正在读取下一章…");
    try {
      const next = await this.source.nextChapter(chapter);
      if (sequence !== this.sequence) return;
      if (!next) {
        this.stop();
        this.setState("idle", "已经读到最后了");
        return;
      }
      this.source.onChapter(next);
      this.play(next.id);
    } catch (err) {
      if (sequence === this.sequence) this.fail(err instanceof Error ? err.message : "下一章加载失败");
    }
  }

  /** A system interruption keeps the same file and position for the next tap. */
  recoverIfStalled(): void {
    if (this.state !== "playing" || !this.recording || !this.audio.paused || this.audio.ended) return;
    if (this.early.shouldRetry()) {
      const sequence = this.sequence;
      void this.audio.play().catch(() => {
        if (this.sequence === sequence) this.setState("paused");
      });
    } else {
      this.setState("paused");
    }
  }

  pause(): void {
    if (!this.isActive) return;
    this.sequence++;
    if (this.state === "buffering") this.recording = undefined;
    this.setState("paused");
    this.audio.pause();
  }

  toggle(): void {
    if (this.isActive) return this.pause();
    if (this.state !== "paused" || !this.recording) return this.play();
    const sequence = ++this.sequence;
    this.early.started();
    this.setState("playing");
    void this.audio.play().catch(() => {
      if (sequence === this.sequence) this.fail("播放失败，请再次点击播放");
    });
  }

  stop(): void {
    this.sequence++;
    this.recording = undefined;
    this.startTime = undefined;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this.source.onTrack();
    this.setState("idle");
  }

  select(id: string): void {
    if (this.isActive) return this.play(id);
    if (this.currentId !== id && this.state === "paused") this.stop();
    this.currentId = id;
  }

  setRate(rate: number): void {
    this.rate = rate;
    this.audio.defaultPlaybackRate = this.audio.playbackRate = rate;
    this.position();
  }

  seek(seconds: number): void {
    if (!this.recording || !Number.isFinite(this.audio.duration)) return;
    this.audio.currentTime = Math.max(0, Math.min(seconds, this.audio.duration));
    this.position();
  }

  nextParagraph(): void {
    const next = this.paragraphStarts.find(start => start > this.audio.currentTime + 0.1);
    this.seek(next ?? (this.paragraphStarts.length ? this.audio.duration : this.audio.currentTime + 15));
  }

  previousParagraph(): void {
    const prev = this.paragraphStarts.filter(start => start < this.audio.currentTime - 0.5).pop();
    this.seek(prev ?? (this.paragraphStarts.length ? 0 : this.audio.currentTime - 15));
  }

  private applyStartTime(): void {
    if (this.startTime === undefined) return;
    if (Math.abs(this.audio.currentTime - this.startTime) > 0.05) this.audio.currentTime = this.startTime;
    this.startTime = undefined;
  }

  private position(): void {
    if (!this.recording) return;
    const position = this.audio.currentTime;
    const duration = this.audio.duration || this.recording.duration;
    if (duration && Number.isFinite(duration)) this.source.onTrack({ position: Math.min(position, duration), duration, rate: this.rate });
    this.source.onCue(this.recording.chapterId, this.recording.cues.find(c => c.start <= position && position < c.end));
  }

  private setState(state: PlayerState, message?: string): void {
    this.state = state;
    this.source.onState(state, message);
  }

  private fail(message: string): void {
    this.stop();
    this.setState("error", message);
  }
}
