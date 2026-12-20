/**
 * Audio playback engine and the game's master clock.
 *
 * Everything time-dependent in the game (lyrics, note highway, scoring, background video)
 * follows `songTimeMs()`, which is the position in the song of the sample that is
 * *currently coming out of the speakers*.
 *
 * Why a decoded AudioBuffer + AudioBufferSourceNode instead of an <audio> element routed
 * through MediaElementAudioSourceNode:
 *  - The clock is the AudioContext's sample clock. We know the exact context time a
 *    playback segment starts at (`start(when, offset)`), so song time is derived
 *    arithmetically, with no dependency on the media element's coarser and
 *    separately-latencied `currentTime`.
 *  - `getOutputTimestamp()` correlates context time with `performance.now()`, so we can
 *    interpolate song time for any frame timestamp (rAF, video frame callbacks), and it
 *    accounts for output latency (cross-checked against baseLatency + outputLatency in
 *    `latency()`).
 *  - Seeking is instant and sample-accurate (start a new source at an offset): song preview
 *    and medley modes seek a lot.
 *  - Decoding goes through the browser's FFmpeg, like USDX did, so MP3 encoder delay /
 *    gapless metadata is handled the same way.
 *  Costs: the whole song is decoded up front (a 4-minute stereo song at 48 kHz is ~90 MB
 *  of float PCM, decoding takes a fraction of a second) and there is no streaming.
 *  Both are acceptable for songs of a few minutes.
 */

/** The subset of the engine that followers (video, overlay, scoring) depend on. */
export interface SongClock {
  /** Song position (ms) audible at `perfNow` (a performance.now()-based timestamp). */
  songTimeMs(perfNow?: number): number;
  readonly playing: boolean;
}

export interface LatencyInfo {
  sampleRate: number;
  baseLatencyMs: number;
  /** NaN when the browser does not report it. */
  outputLatencyMs: number;
  /** ctx.currentTime minus the audible context time, measured via getOutputTimestamp(). */
  measuredPipelineMs: number;
  clockSource: "outputTimestamp" | "currentTime-latency";
}

/**
 * One stretch of continuous playback, in *render* context time (the AudioContext clock
 * at which samples are produced; they are heard `outputLatency` later): song position
 * `songMs` was rendered at `ctxStart`, and playback stopped at `ctxEnd` (Infinity while
 * playing).
 */
interface PlaySegment {
  ctxStart: number;
  ctxEnd: number;
  songMs: number;
}

/** Delay between asking to play and the first sample being scheduled (seconds). */
const START_LEAD_S = 0.01;
/** Raw clock deviations larger than this are treated as a discontinuity, not jitter. */
const SNAP_MS = 25;
/** Low-pass factor for the perf-clock -> song-clock offset (per query). */
const SMOOTHING = 0.05;

export class AudioEngine implements SongClock {
  readonly ctx: AudioContext;
  private buffer: AudioBuffer | null = null;
  private source: AudioBufferSourceNode | null = null;
  private _playing = false;
  /** Context time (audible coordinates) at which the current segment starts... */
  private anchorCtx = 0;
  /** ...and the song position (ms) of that first sample. */
  private anchorSongMs = 0;
  private pausedAtMs = 0;
  /** Filtered (songTime - performance.now()) while playing; null = re-acquire. */
  private offsetMs: number | null = null;
  /** Recent playback segments, newest last (for mapping mic frames to song time). */
  private history: PlaySegment[] = [];

  constructor(ctx: AudioContext = new AudioContext({ latencyHint: "interactive" })) {
    this.ctx = ctx;
  }

  get playing(): boolean {
    return this._playing;
  }

  get durationMs(): number {
    return this.buffer ? this.buffer.duration * 1000 : 0;
  }

  get audioBuffer(): AudioBuffer | null {
    return this.buffer;
  }

  /** Fetches and decodes a song. Returns the time spent (ms) in fetch and decode. */
  async load(url: string, signal?: AbortSignal): Promise<{ fetchMs: number; decodeMs: number }> {
    this.stop();
    this.buffer = null;
    const t0 = performance.now();
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const bytes = await res.arrayBuffer();
    const t1 = performance.now();
    this.buffer = await this.ctx.decodeAudioData(bytes);
    const t2 = performance.now();
    this.pausedAtMs = 0;
    this.history = [];
    return { fetchMs: t1 - t0, decodeMs: t2 - t1 };
  }

  /** Uses an already decoded (or generated) buffer, e.g. calibration tones. */
  loadBuffer(buffer: AudioBuffer): void {
    this.stop();
    this.buffer = buffer;
    this.history = [];
  }

  /**
   * Starts playback at song position `fromMs`. `atCtxTime` schedules the first sample at
   * that render context time (tests align playback to a fake microphone this way);
   * default: as soon as possible.
   */
  async play(fromMs: number = this.pausedAtMs, atCtxTime?: number): Promise<void> {
    if (!this.buffer) throw new Error("no audio loaded");
    if (this.ctx.state !== "running") await this.ctx.resume();
    this.stopSource();
    const startAt = Math.max(this.ctx.currentTime + START_LEAD_S, atCtxTime ?? 0);
    const offsetS = Math.max(0, fromMs) / 1000;
    const src = new AudioBufferSourceNode(this.ctx, { buffer: this.buffer });
    src.connect(this.ctx.destination);
    src.start(startAt, offsetS);
    this.source = src;
    src.onended = () => {
      if (this.source !== src) return; // replaced by a seek/stop
      this.pausedAtMs = this.durationMs;
      this.source = null;
      this._playing = false;
      this.endSegment(startAt + (this.durationMs - offsetS * 1000) / 1000);
    };
    this.anchorCtx = startAt;
    this.anchorSongMs = offsetS * 1000;
    this.offsetMs = null;
    this._playing = true;
    this.history.push({ ctxStart: startAt, ctxEnd: Infinity, songMs: offsetS * 1000 });
    if (this.history.length > 8) this.history.shift();
  }

  pause(): void {
    if (!this._playing) return;
    this.pausedAtMs = this.songTimeMs();
    this.stopSource();
    this._playing = false;
  }

  /** Jumps to `ms`; keeps playing if playing. */
  async seek(ms: number): Promise<void> {
    const clamped = Math.min(Math.max(0, ms), this.durationMs);
    if (this._playing) await this.play(clamped);
    else this.pausedAtMs = clamped;
  }

  stop(): void {
    this.stopSource();
    this._playing = false;
    this.pausedAtMs = 0;
    this.history = [];
  }

  /**
   * Song position (ms) of the sample rendered at context time `ctxTime`, or null if
   * nothing of this song was playing then. Covers past segments too, so frames that
   * arrive late (phones) or were captured before a seek map to the right position.
   */
  songMsAtCtx(ctxTime: number): number | null {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const seg = this.history[i];
      if (ctxTime >= seg.ctxStart && ctxTime < seg.ctxEnd) return seg.songMs + (ctxTime - seg.ctxStart) * 1000;
    }
    return null;
  }

  /** The render context time that is audible at `perfNow` (a performance.now() time). */
  audibleCtxAtPerf(perfNow: number): number {
    return this.audibleContextTime(perfNow);
  }

  private endSegment(ctxEnd: number): void {
    const last = this.history[this.history.length - 1];
    if (last && last.ctxEnd === Infinity) last.ctxEnd = Math.max(last.ctxStart, ctxEnd);
  }

  /**
   * Smoothed song time. Uses `rawSongTimeMs` and low-pass filters its offset against
   * performance.now(), which removes the step-wise updates of the audio clock (it advances
   * per device callback) while still following the audio hardware clock over time.
   */
  songTimeMs(perfNow: number = performance.now()): number {
    if (!this._playing) return this.pausedAtMs;
    const raw = this.rawSongTimeMs(perfNow);
    const offset = raw - perfNow;
    if (this.offsetMs === null || Math.abs(offset - this.offsetMs) > SNAP_MS) this.offsetMs = offset;
    else this.offsetMs += (offset - this.offsetMs) * SMOOTHING;
    return Math.max(this.anchorSongMs, perfNow + this.offsetMs);
  }

  /** Unfiltered song time from the audio clock, for diagnostics. */
  rawSongTimeMs(perfNow: number = performance.now()): number {
    if (!this._playing) return this.pausedAtMs;
    const audible = this.audibleContextTime(perfNow);
    if (audible <= this.anchorCtx) return this.anchorSongMs; // segment not audible yet
    return this.anchorSongMs + (audible - this.anchorCtx) * 1000;
  }

  latency(): LatencyInfo {
    const now = performance.now();
    const ts = this.outputTimestamp();
    const outputLatency = (this.ctx as AudioContext & { outputLatency?: number }).outputLatency;
    return {
      sampleRate: this.ctx.sampleRate,
      baseLatencyMs: (this.ctx.baseLatency ?? NaN) * 1000,
      outputLatencyMs: outputLatency === undefined ? NaN : outputLatency * 1000,
      measuredPipelineMs: (this.ctx.currentTime - this.audibleContextTime(now)) * 1000,
      clockSource: ts ? "outputTimestamp" : "currentTime-latency",
    };
  }

  /** Context time (s) of the sample being heard at `perfNow`. */
  private audibleContextTime(perfNow: number): number {
    const ts = this.outputTimestamp();
    if (ts) return ts.contextTime + (perfNow - ts.performanceTime) / 1000;
    const outputLatency = (this.ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0;
    return this.ctx.currentTime - (this.ctx.baseLatency ?? 0) - outputLatency;
  }

  private outputTimestamp(): { contextTime: number; performanceTime: number } | null {
    const ts = this.ctx.getOutputTimestamp?.();
    if (!ts || ts.contextTime === undefined || !ts.performanceTime) return null;
    return { contextTime: ts.contextTime, performanceTime: ts.performanceTime };
  }

  private stopSource(): void {
    if (!this.source) return;
    this.endSegment(this.ctx.currentTime);
    const src = this.source;
    this.source = null;
    src.onended = null;
    try {
      src.stop();
    } catch {
      // already stopped
    }
    src.disconnect();
  }
}
