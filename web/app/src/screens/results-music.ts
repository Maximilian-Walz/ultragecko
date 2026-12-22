/**
 * The song again, quietly, on the results screen (as in UltraStar): after the race and its
 * chord, a passage from the song's preview start (`previewStartMs`: #PREVIEWSTART, the
 * medley, the chorus guessed from the lyrics, else 40 % in; the same start as the song
 * select preview) fades in at a third of the song's volume and loops; leaving fades it out.
 * Nothing plays while the song select preview is muted (Ctrl+M) or the song has no audio.
 * With "Even out song volume" on, the third is of the evened-out level (times the song's
 * loudness gain, up to full volume).
 */
import { api, type SongDetail } from "../api";
import { songGain } from "../playback/loudness";
import { settings } from "../settings";
import { previewStartMs } from "../select/preview";

/** A third of the song's volume (songs play at full volume). */
export const RESULTS_MUSIC_VOLUME = 0.33;
const FADE_IN_MS = 2000;
const FADE_OUT_MS = 800;
/** Length of the looped passage. */
const PASSAGE_MS = 30_000;

export class ResultsMusic {
  /** The playing element (tests read its volume and position). */
  audio: HTMLAudioElement | null = null;
  private fadeTimer = 0;
  private stopped = false;
  /** The level the passage fades in to: a third of the song's (evened-out) volume. */
  readonly volume: number;

  constructor(private readonly song: SongDetail) {
    this.volume = Math.min(1, RESULTS_MUSIC_VOLUME * songGain(song, settings.value.evenVolume));
  }

  /** Whether this song can play here. */
  static available(song: SongDetail, muted: boolean): boolean {
    return !muted && song.playable && !!song.media.audio?.available;
  }

  start(): void {
    if (this.stopped || this.audio) return;
    const a = new Audio();
    a.preload = "auto";
    a.volume = 0;
    a.src = api.mediaUrl(this.song.id, "audio");
    this.audio = a;
    const from = previewStartMs(this.song) / 1000;
    let end = from + PASSAGE_MS / 1000;
    a.addEventListener(
      "loadedmetadata",
      () => {
        if (this.stopped) return;
        if (Number.isFinite(a.duration)) {
          if (from < a.duration - 5) a.currentTime = from;
          end = Math.min(end, a.duration - 0.5);
        }
        a.play().then(
          () => {
            // stop() ran while play() was pending: it already released the element; a
            // fade-in now would replace (cancel) its fade-out and leave the music playing.
            if (this.stopped) return release(a);
            this.fade(this.volume, FADE_IN_MS);
          },
          () => {},
        );
      },
      { once: true },
    );
    // The passage loops: fade out at its end, back to its start, fade in.
    let looping = false;
    a.addEventListener("timeupdate", () => {
      if (looping || this.stopped || a.currentTime < end - FADE_OUT_MS / 1000) return;
      looping = true;
      this.fade(0, FADE_OUT_MS, () => {
        if (this.stopped) return;
        a.currentTime = from;
        looping = false;
        this.fade(this.volume, FADE_IN_MS);
      });
    });
  }

  /**
   * Fades out and releases the audio (leaving the results screen). Idempotent; nothing that
   * resolves later (metadata, play(), the loop's fades) can start it again.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    const a = this.audio;
    if (!a) return;
    // Not audible yet (still loading, or play() pending): release it at once.
    if (a.paused || a.volume === 0) {
      clearInterval(this.fadeTimer);
      release(a);
      return;
    }
    this.fade(0, FADE_OUT_MS, () => release(a), true);
  }

  /** Ramps the volume; a newer fade replaces an older one, except that nothing replaces the final fade-out. */
  private fade(to: number, ms: number, done?: () => void, final = false): void {
    const a = this.audio;
    if (!a || (this.stopped && !final)) return;
    clearInterval(this.fadeTimer);
    const from = a.volume;
    const t0 = performance.now();
    this.fadeTimer = window.setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      a.volume = Math.max(0, Math.min(1, from + (to - from) * k));
      if (k >= 1) {
        clearInterval(this.fadeTimer);
        done?.();
      }
    }, 30);
  }
}

/** Stops and unloads an element (also aborts its pending load and any pending play()). */
function release(a: HTMLAudioElement): void {
  a.pause();
  a.removeAttribute("src");
  a.load();
}
