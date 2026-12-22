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
 *  Cost: the song is held as decoded float PCM (a 4-minute stereo song at 48 kHz is
 *  ~90 MB), and there is no streaming.
 *
 * Starting before the whole file is decoded (`load`): decoding a whole song takes
 * 0.5–3.5 s, so the file is streamed in and its first part (the "head", about 20 s, sized
 * by `headBytes`) is decoded on its own and played at once, while the whole file decodes
 * in the background. When it is done, playback hands over from the head to the whole
 * buffer at an exact sample frame: the head's source is stopped and the whole buffer's
 * source started at the same frame-exact context time, at the buffer position the head
 * would have reached there. The clock never notices: the playback segment simply goes on.
 * This relies on a decoded prefix being bit-identical to the start of the whole decode
 * (same priming/encoder-delay handling, same resampling), which holds for every format
 * the library has (shell/e2e/audio-head-e2e.mts checks it, also across a whole library,
 * and records the engine's output across a hand-over). At the hand-over the two are
 * compared once more; should they ever differ, the hand-over still continues at the right
 * position and the format is decoded whole for the rest of the session. Positions the
 * head does not reach (a seek far ahead, a resume) wait for the whole buffer; formats not
 * known to work, short songs and failures decode the whole file first, as before.
 *
 * Volume (`setGain`, the song's loudness gain, playback/loudness.ts): every source plays
 * through one GainNode in front of `output`, so the head and the whole buffer get the same
 * gain and the hand-over stays seamless. It only scales samples: the clock, the scheduling
 * and the microphones are not involved. Set between songs, never during one.
 */
import { exactFrame, exactNearestFrame, firstDifference, HEAD_CODECS, HEAD_MAX_SHARE, HEAD_MIN_AHEAD_MS, HEAD_TAIL_GUARD_S, headBytes, id3v2Size } from "./head";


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

export interface LoadOptions {
  signal?: AbortSignal;
  /** Song position playback will start from (the head has to reach well beyond it). */
  fromMs?: number;
  /** Rough song length (ms), e.g. the chart's end: sizes the head. */
  roughLengthMs?: number;
  /** The audio format as the server sniffed it (`audio_codec`); unknown formats decode whole. */
  codec?: string | null;
  /** false: decode the whole file before playing (as before the quick start). */
  quickStart?: boolean;
}

export interface LoadResult {
  /** "head": playable from the head, the whole file still decoding; "full": decoded whole. */
  mode: "head" | "full";
  /** ms until the bytes that were decoded for the start had arrived. */
  fetchMs: number;
  /** ms of the decode the start waited for. */
  decodeMs: number;
  /** Size of the head (bytes) if one was decoded, else 0. */
  headBytes: number;
}

/** What happened when the whole buffer arrived (tests and the perf harness read it). */
export interface HandoverInfo {
  /** ms from load() until the whole buffer was installed. */
  completeMs: number;
  /** ms the whole file took to decode. */
  fullDecodeMs: number;
  /** Whether the head was a bit-exact prefix of the whole decode (null: no head was used). */
  matched: boolean | null;
  /** Frame-exact context time (s) at which the whole buffer took over, null if no source was switched. */
  ctxTime: number | null;
  /** Song position (ms) of that first sample from the whole buffer. */
  songMs: number | null;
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
/** The hand-over is scheduled this far ahead, so it is in place before the render thread gets there. */
const HANDOVER_LEAD_S = 0.2;
/** Playing from the head needs at least this much of it ahead (s); else wait for the whole buffer. */
const HEAD_MIN_PLAY_S = 3;

/** Formats whose head did not match the whole decode this session: these decode whole. */
const headOff = new Set<string>();

function abortError(): Error {
  return new DOMException("The load was aborted.", "AbortError");
}

export class AudioEngine implements SongClock {
  readonly ctx: AudioContext;
  /** Where songs are played to, after the gain (tests put a recorder in between). */
  output: AudioNode;
  /** The song's gain node (created on first use, connected to `output`). */
  private gainNode: GainNode | null = null;
  private gainOutput: AudioNode | null = null;
  private _gain = 1;
  /** The whole song, once decoded. */
  private full: AudioBuffer | null = null;
  /** The song's first part while the whole decodes, with its trusted length in frames. */
  private head: AudioBuffer | null = null;
  private headSafe = 0;
  private headCodec = "";
  private source: AudioBufferSourceNode | null = null;
  /** The head's source after a hand-over, until its scheduled stop. */
  private retiring: AudioBufferSourceNode | null = null;
  private sourceBuf: AudioBuffer | null = null;
  /** Context frame the current source starts at and the buffer frame it starts from. */
  private srcStartFrame = 0;
  private srcOffsetFrame = 0;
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
  /** Bumped by every play/pause/stop: a play() waiting for the whole buffer gives up when it changed. */
  private gen = 0;
  /** Bumped by every load/release: a decode finishing for an older load is dropped. */
  private loadGen = 0;
  /** A play() waiting for the whole buffer: the position it will start from. */
  private pendingFromMs: number | null = null;
  /** The head ran out before the whole buffer was there; it resumes from there when it is. */
  private stalled = false;
  /** Times the head ran out (tests). */
  stalls = 0;
  /** Resolves once the whole song is decoded and installed; rejects if decoding it fails. */
  complete: Promise<void> = Promise.resolve();
  /** Set when the whole buffer arrived after a head start (tests, perf harness). */
  handover: HandoverInfo | null = null;
  /** Tests only: delays installing the whole buffer by this many ms. */
  static testFullDelayMs = 0;

  constructor(ctx: AudioContext = new AudioContext({ latencyHint: "interactive" })) {
    this.ctx = ctx;
    this.output = ctx.destination;
  }

  get playing(): boolean {
    return this._playing;
  }

  /** The linear gain songs play at (1: unchanged). */
  get gain(): number {
    return this._gain;
  }

  /** Sets the song's gain (linear). Call before `play`; it applies to the whole song. */
  setGain(gain: number): void {
    this._gain = Number.isFinite(gain) && gain >= 0 ? gain : 1;
    if (this.gainNode) this.gainNode.gain.value = this._gain;
  }

  /** The node sources connect to: the gain node, (re)connected to the current `output`. */
  private sink(): AudioNode {
    if (!this.gainNode || this.gainOutput !== this.output) {
      this.gainNode?.disconnect();
      this.gainNode = new GainNode(this.ctx, { gain: this._gain });
      this.gainNode.connect(this.output);
      this.gainOutput = this.output;
    }
    return this.gainNode;
  }

  /** The song's length; Infinity while only the head is decoded; 0 with nothing loaded. */
  get durationMs(): number {
    if (this.full) return this.full.duration * 1000;
    return this.head ? Infinity : 0;
  }

  /** True once the whole song is decoded. */
  get isComplete(): boolean {
    return this.full !== null;
  }

  /** The whole song's buffer, or the head while the whole one decodes. */
  get audioBuffer(): AudioBuffer | null {
    return this.full ?? this.head;
  }

  /**
   * Fetches and decodes a song. Resolves once it can play from `opts.fromMs`: from the
   * head ("head", the whole file still decoding, see `complete`) or decoded whole ("full").
   */
  async load(url: string, opts: LoadOptions = {}): Promise<LoadResult> {
    this.release();
    const lg = this.loadGen;
    const { signal } = opts;
    const t0 = performance.now();
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const total = Number(res.headers.get("content-length") ?? NaN);
    const codec = opts.codec ?? "";
    const quick =
      opts.quickStart !== false && HEAD_CODECS.has(codec) && !headOff.has(codec) && !!res.body && !res.headers.get("content-encoding");
    const sized = (skip: number) => (quick ? headBytes(total - skip, opts.fromMs ?? 0, opts.roughLengthMs ?? 0) : 0);
    let nHead = sized(0);
    if (!nHead) {
      const bytes = await res.arrayBuffer();
      const t1 = performance.now();
      const buf = await this.ctx.decodeAudioData(bytes);
      const t2 = performance.now();
      if (lg !== this.loadGen) throw abortError();
      this.full = buf;
      this.complete = Promise.resolve();
      return { mode: "full", fetchMs: t1 - t0, decodeMs: t2 - t1, headBytes: 0 };
    }

    // Stream the file in; decode the head as soon as its bytes are there, the whole file at the end.
    let data = new Uint8Array(total);
    let headDecoded: (b: AudioBuffer | null) => void = () => {};
    const headP = new Promise<AudioBuffer | null>((r) => (headDecoded = r));
    let headAt = NaN;
    let headStarted = false;
    const reader = res.body!.getReader();
    const bytesIn = (async () => {
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > data.length) {
          // More than announced (should not happen): grow.
          const bigger = new Uint8Array(Math.max(data.length * 2, got + value.length));
          bigger.set(data.subarray(0, got));
          data = bigger;
        }
        data.set(value, got);
        if (got === 0 && value.length >= 10) {
          // An ID3v2 tag (cover art) comes before the audio: the head has to reach past it.
          const tag = id3v2Size(value);
          const n = tag ? sized(tag) : nHead;
          nHead = n && tag + n <= total * HEAD_MAX_SHARE ? tag + n : 0;
          if (!nHead) {
            headStarted = true;
            headDecoded(null);
          }
        }
        got += value.length;
        if (!headStarted && got >= nHead) {
          headStarted = true;
          headAt = performance.now();
          this.ctx.decodeAudioData(data.slice(0, nHead).buffer).then(headDecoded, () => headDecoded(null));
        }
      }
      if (!headStarted) headDecoded(null);
      if (got !== data.length) data = data.slice(0, got);
      return performance.now();
    })();
    bytesIn.catch(() => headDecoded(null));
    const fullP = bytesIn.then(async (allAt) => {
      const buf = await this.ctx.decodeAudioData(data.buffer);
      return { buf, decodeMs: performance.now() - allAt };
    });
    this.complete = fullP.then(
      async ({ buf, decodeMs }) => {
        if (AudioEngine.testFullDelayMs > 0) await new Promise((r) => setTimeout(r, AudioEngine.testFullDelayMs));
        if (lg !== this.loadGen) return;
        this.installFull(buf, decodeMs, performance.now() - t0);
      },
      (e) => {
        if (lg !== this.loadGen) return;
        throw e;
      },
    );
    this.complete.catch(() => {}); // reported through `complete` / load()
    const head = await headP;
    const t2 = performance.now();
    if (lg !== this.loadGen || signal?.aborted) throw abortError();
    const sr = this.ctx.sampleRate;
    const safe = head ? head.length - Math.ceil(HEAD_TAIL_GUARD_S * sr) : 0;
    if (head && head.sampleRate === sr && (safe / sr) * 1000 >= (opts.fromMs ?? 0) + HEAD_MIN_AHEAD_MS) {
      if (this.full) return { mode: "full", fetchMs: headAt - t0, decodeMs: t2 - headAt, headBytes: nHead };
      this.head = head;
      this.headSafe = safe;
      this.headCodec = codec;
      return { mode: "head", fetchMs: headAt - t0, decodeMs: t2 - headAt, headBytes: nHead };
    }
    // The head failed or does not reach far enough: wait for the whole file.
    const tWait = performance.now();
    await this.complete;
    if (lg !== this.loadGen) throw abortError();
    return { mode: "full", fetchMs: tWait - t0, decodeMs: this.handover?.fullDecodeMs ?? NaN, headBytes: nHead };
  }

  /** Uses an already decoded (or generated) buffer, e.g. calibration tones. */
  loadBuffer(buffer: AudioBuffer): void {
    this.release();
    this.full = buffer;
  }

  /** Stops and lets go of the song: buffers are dropped, decodes still running are ignored. */
  release(): void {
    this.stop();
    this.loadGen++;
    this.full = null;
    this.head = null;
    this.headSafe = 0;
    this.handover = null;
    this.stalls = 0;
    this.complete = Promise.resolve();
  }

  /**
   * Starts playback at song position `fromMs`. `atCtxTime` schedules the first sample at
   * that render context time (tests align playback to a fake microphone this way);
   * default: as soon as possible. Start and position are rounded to whole sample frames.
   * A position the head does not reach waits for the whole buffer (whatever plays now
   * keeps playing until then).
   */
  async play(fromMs: number = this.pausedAtMs, atCtxTime?: number): Promise<void> {
    const gen = ++this.gen;
    this.stalled = false;
    this.pendingFromMs = null;
    let buf = this.bufferFor(fromMs);
    if (!buf) {
      if (!this.head) throw new Error("no audio loaded");
      this.pendingFromMs = fromMs;
      try {
        await this.complete;
      } catch {
        return; // the failure is reported through `complete`
      }
      if (gen !== this.gen) return;
      this.pendingFromMs = null;
      buf = this.full;
      if (!buf) return;
    }
    // A seek to "the end" made before the length was known.
    fromMs = Math.min(fromMs, buf.duration * 1000);
    if (this.ctx.state !== "running") await this.ctx.resume();
    if (gen !== this.gen) return;
    this.stopSource();
    const sr = this.ctx.sampleRate;
    const startFrame = exactFrame(Math.max(this.ctx.currentTime + START_LEAD_S, atCtxTime ?? 0), sr);
    const offsetFrame = exactNearestFrame(Math.max(0, fromMs) / 1000, sr);
    const startAt = startFrame / sr;
    this.startSource(buf, startFrame, offsetFrame);
    this.anchorCtx = startAt;
    this.anchorSongMs = (offsetFrame / sr) * 1000;
    this.offsetMs = null;
    this._playing = true;
    this.history.push({ ctxStart: startAt, ctxEnd: Infinity, songMs: this.anchorSongMs });
    if (this.history.length > 8) this.history.shift();
  }

  pause(): void {
    this.gen++;
    this.stalled = false;
    const pending = this.pendingFromMs;
    this.pendingFromMs = null;
    if (!this._playing) {
      if (pending !== null) this.pausedAtMs = pending;
      return;
    }
    // A seek still waiting for the whole buffer counts as done.
    this.pausedAtMs = pending ?? this.songTimeMs();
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
    this.gen++;
    this.stalled = false;
    this.pendingFromMs = null;
    this.stopSource();
    this._playing = false;
    this.pausedAtMs = 0;
    this.history = [];
  }

  /** The buffer to play from `fromMs`: the whole one, else the head if it reaches far enough. */
  private bufferFor(fromMs: number): AudioBuffer | null {
    if (this.full) return this.full;
    if (!this.head) return null;
    const frame = (Math.max(0, fromMs) / 1000) * this.ctx.sampleRate;
    return frame + HEAD_MIN_PLAY_S * this.ctx.sampleRate <= this.headSafe ? this.head : null;
  }

  /** Starts `buf` from buffer frame `offsetFrame` at context frame `startFrame` (both exact). */
  private startSource(buf: AudioBuffer, startFrame: number, offsetFrame: number): void {
    const sr = this.ctx.sampleRate;
    const src = new AudioBufferSourceNode(this.ctx, { buffer: buf });
    src.connect(this.sink());
    const isHead = buf === this.head;
    if (isHead) {
      // The head plays up to its trusted end at most; the hand-over normally comes long before.
      src.start(startFrame / sr, offsetFrame / sr, Math.max(0, this.headSafe - offsetFrame) / sr);
    } else {
      src.start(startFrame / sr, offsetFrame / sr);
    }
    this.source = src;
    this.sourceBuf = buf;
    this.srcStartFrame = startFrame;
    this.srcOffsetFrame = offsetFrame;
    src.onended = () => {
      if (this.source !== src) return; // replaced by a seek/stop/hand-over
      this.source = null;
      this.sourceBuf = null;
      src.disconnect();
      const endFrame = isHead ? this.headSafe : buf.length;
      const endCtx = (startFrame + Math.max(0, endFrame - offsetFrame)) / sr;
      this.endSegment(endCtx);
      this._playing = false;
      if (!isHead) {
        this.pausedAtMs = this.durationMs;
        return;
      }
      // The head ran out before the whole buffer arrived: continue from here once it does.
      this.stalls++;
      this.pausedAtMs = (this.headSafe / sr) * 1000;
      if (this.full) void this.play(this.pausedAtMs);
      else this.stalled = true;
    };
  }

  /** The whole song is decoded: check it against the head, then hand playback over to it. */
  private installFull(full: AudioBuffer, fullDecodeMs: number, completeMs: number): void {
    const head = this.head;
    this.full = full;
    this.head = null;
    const info: HandoverInfo = { completeMs, fullDecodeMs, matched: null, ctxTime: null, songMs: null };
    this.handover = info;
    if (!head) return;
    const diff = firstDifference(head, full, this.headSafe);
    info.matched = diff < 0;
    if (diff >= 0) {
      // Never expected (see the file comment); the whole buffer is right, so continue with it.
      console.warn(`audio: the decoded head differs from the whole decode at frame ${diff} (${this.headCodec}); decoding whole from now on`);
      headOff.add(this.headCodec);
    }
    if (this.stalled) {
      this.stalled = false;
      void this.play(this.pausedAtMs);
      return;
    }
    // A play() waiting for this buffer starts it itself.
    if (this.pendingFromMs !== null || !this.source || this.sourceBuf !== head) return;
    const sr = this.ctx.sampleRate;
    let k = exactFrame(this.ctx.currentTime + HANDOVER_LEAD_S, sr);
    let pos = this.srcOffsetFrame + (k - this.srcStartFrame);
    // Both the context frame and the buffer frame have to be exact.
    while ((pos / sr) * sr !== pos) {
      k = exactFrame((k + 1) / sr, sr);
      pos = this.srcOffsetFrame + (k - this.srcStartFrame);
    }
    if (pos >= this.headSafe || pos >= full.length) return; // the head ends first: its end continues (onended)
    const old = this.source;
    old.onended = () => {
      old.disconnect();
      if (this.retiring === old) this.retiring = null;
    };
    old.stop(k / sr);
    this.retiring = old;
    this.startSource(full, k, pos);
    info.ctxTime = k / sr;
    info.songMs = (pos / sr) * 1000;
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
    const retiring = this.retiring;
    this.retiring = null;
    if (retiring) {
      retiring.onended = null;
      try {
        retiring.stop();
      } catch {
        // already stopped
      }
      retiring.disconnect();
    }
    if (!this.source) return;
    this.endSegment(this.ctx.currentTime);
    const src = this.source;
    this.source = null;
    this.sourceBuf = null;
    src.onended = null;
    try {
      src.stop();
    } catch {
      // already stopped
    }
    src.disconnect();
  }
}
