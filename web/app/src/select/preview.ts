/**
 * Audio preview of the focused song in song select: starts at the song's preview start
 * after a short debounce (so scrolling through the list stays quiet), fades in, and fades
 * out when focus moves on. Streams through an <audio> element (no full decode).
 * While muted nothing is requested at all (no element, no fetch, no decode).
 * With "Even out song volume" on, each preview plays at the preview volume times the song's
 * loudness gain (playback/loudness.ts); an element cannot play above full volume, so a boost
 * stops there.
 */
import { api, type SongSummary } from "../api";
import { songGain } from "../playback/loudness";
import { settings } from "../settings";

const DEBOUNCE_MS = 450;
const FADE_IN_MS = 1200;
const FADE_OUT_MS = 350;
/** Preview length before it fades out on its own. */
const PLAY_MS = 30_000;

/**
 * Where a song's highlight starts (ms): the song select preview and the results screen's
 * replay both start here. The server's `preview_start_ms` is #PREVIEWSTART, else the
 * medley start, else the chorus guessed from the lyrics (core `Song::preview_start_ms`);
 * without any of them, 40 % into the sung part.
 */
export function previewStartMs(s: SongSummary): number {
  if (s.preview_start_ms !== null) return s.preview_start_ms;
  return s.notes_end_ms ? s.notes_end_ms * 0.4 : 30_000;
}

export class PreviewPlayer {
  volume = 0.7;
  /** Muted: `focus()` requests nothing; muting fades out what plays. */
  private _muted = false;
  /** Number of previews started (fetches requested), for tests. */
  started = 0;
  /** Id of the song currently audible (or fading in), for tests and the UI. */
  playingId: string | null = null;
  onState: ((id: string | null) => void) | null = null;

  private current: HTMLAudioElement | null = null;
  private timer = 0;
  private stopTimer = 0;

  /** Volume the current preview fades in to (tests). */
  targetVolume = 0;

  /** Position (s) of the audible preview, or null if nothing plays (tests, UI). */
  get position(): number | null {
    const a = this.current;
    return a && !a.paused && a.volume > 0 ? a.currentTime : null;
  }

  get muted(): boolean {
    return this._muted;
  }

  /** Mutes (fades out and releases the current preview) or unmutes (then plays `song`). */
  setMuted(muted: boolean, song: SongSummary | null): void {
    this._muted = muted;
    if (muted) this.stop();
    else this.focus(song);
  }

  /** Requests a preview for `song` (null: silence). */
  focus(song: SongSummary | null): void {
    clearTimeout(this.timer);
    if (song && song.id === this.playingId && !this._muted) return;
    this.fadeOutCurrent();
    if (!song || !song.playable || this._muted) return;
    this.timer = window.setTimeout(() => this.start(song), DEBOUNCE_MS);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.fadeOutCurrent();
  }

  private start(song: SongSummary): void {
    if (this._muted) return;
    this.started++;
    const a = new Audio();
    // Metadata first: the same start time as "auto" (measured: 508 vs 509 ms median from
    // key to sound, incl. the debounce) without fetching far ahead (docs/performance.md).
    a.preload = "metadata";
    a.volume = 0;
    a.src = api.mediaUrl(song.id, "audio");
    this.current = a;
    this.playingId = song.id;
    this.onState?.(song.id);
    const volume = Math.min(1, this.volume * songGain(song, settings.value.evenVolume));
    this.targetVolume = volume;
    const begin = () => {
      if (this.current !== a) return;
      const start = previewStartMs(song) / 1000;
      if (Number.isFinite(a.duration) && start < a.duration - 5) a.currentTime = start;
      a.play()
        .then(() => ramp(a, volume, FADE_IN_MS))
        .catch(() => {});
    };
    a.addEventListener("loadedmetadata", begin, { once: true });
    a.addEventListener("ended", () => this.current === a && this.fadeOutCurrent());
    clearTimeout(this.stopTimer);
    this.stopTimer = window.setTimeout(() => this.current === a && this.fadeOutCurrent(), PLAY_MS);
  }

  private fadeOutCurrent(): void {
    const a = this.current;
    this.current = null;
    if (this.playingId !== null) {
      this.playingId = null;
      this.onState?.(null);
    }
    if (!a) return;
    ramp(a, 0, FADE_OUT_MS).then(() => {
      a.pause();
      a.removeAttribute("src");
      a.load();
    });
  }
}

const ramps = new WeakMap<HTMLAudioElement, number>();

/** Linear volume ramp; a new ramp on the same element replaces the running one. */
function ramp(a: HTMLAudioElement, to: number, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const from = a.volume;
    const t0 = performance.now();
    const id = (ramps.get(a) ?? 0) + 1;
    ramps.set(a, id);
    const step = () => {
      if (ramps.get(a) !== id) return resolve();
      const p = Math.min(1, (performance.now() - t0) / ms);
      a.volume = Math.max(0, Math.min(1, from + (to - from) * p));
      if (p < 1) setTimeout(step, 25);
      else resolve();
    };
    step();
  });
}
