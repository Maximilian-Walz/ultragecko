import type { SongClock } from "./audio-engine";

/**
 * Slaves a (muted) background <video> to the song clock.
 *
 * Video position target = songTime + videoGap (UltraStar #VIDEOGAP semantics as in USDX:
 * a positive gap skips into the video, a negative gap delays its start).
 *
 * What is measured: `requestVideoFrameCallback` reports, for each composited frame, its
 * media time and expected display time. Presented drift = media time − target(song time
 * at that display time). A frame is reported on its *first* display, so with perfect sync
 * the drift lies in the band (−refresh interval, 0]; anywhere inside it is equally right
 * (with a 30 fps video on a 60 Hz display, Chromium locks a fixed 2:2 cadence whose phase
 * can sit anywhere in the band).
 *
 * Control, evaluated over windows of presented frames:
 *  - Median presented drift inside the band (± a small tolerance; ± half a video frame more
 *    when the video rate divides the display rate, see onFrame): do nothing. playbackRate
 *    stays at exactly 1, so Chromium's cadence-based frame selection stays undisturbed.
 *  - Outside: one corrective pulse. playbackRate = 1 ± correctionRate for exactly as long
 *    as it takes to move the median to the band centre, then back to 1, then a settling
 *    pause in which samples are ignored before the next window starts.
 *  - |video.currentTime − target| > hardThresholdMs (start, seeks, stalls): "park ahead and
 *    wait": pause, seek to target + margin (≥ 1.5× the learned seek latency), and call
 *    play() when the audio reaches the parked frame minus the learned play latency.
 *  - No frame callbacks (e.g. the compositor is not producing frames): the same pulse
 *    logic on a low-passed currentTime drift with a wide deadband.
 *
 * Why not the spike's controller (measured on real 25/29.97 fps library videos, see
 * docs/spike-shell-playback.md, "Video sync controller, revisited"): with 29.97 fps on a
 * 60 Hz display Chromium holds a 2:2 cadence, so at playbackRate 1 the presented drift ramps
 * by ~1 ms/s and Chromium repeats a frame when it reaches about half a frame: a sawtooth of
 * one frame period that is correct behaviour. The spike's controller treated it as error:
 * it nudged playbackRate continuously from a low-passed currentTime drift (±8 ms) and
 * trimmed a bias on the currentTime target from the presented drift. Each nudge knocked the
 * renderer out of its cadence and each bias step became a new currentTime error, a limit
 * cycle with 12–330 rate changes per 30 s and excursions of 30–60 ms (once 230 ms).
 */
export interface VideoSyncOptions {
  videoGapMs: number;
  /** currentTime error that triggers a park-ahead resync. */
  hardThresholdMs: number;
  /** Allowed excursion of the windowed median beyond the ideal band (see onFrame). */
  toleranceMs: number;
  /** Length of a presented-drift evaluation window. */
  windowMs: number;
  /** Minimum presented frames per window. */
  minSamples: number;
  /** playbackRate deviation used for a correction pulse. */
  correctionRate: number;
  /** Samples are ignored this long after a pulse, seek or play. */
  settleMs: number;
  /** Minimum distance to park the video ahead of the audio when (re)starting. */
  minSeekAheadMs: number;
}

export const defaultVideoSyncOptions: VideoSyncOptions = {
  videoGapMs: 0,
  hardThresholdMs: 150,
  toleranceMs: 6,
  windowMs: 1500,
  minSamples: 12,
  correctionRate: 0.04,
  settleMs: 700,
  minSeekAheadMs: 80,
};

export interface PresentedFrame {
  driftMs: number;
  mediaTimeMs: number;
  expectedDisplayTime: number;
  presentedFrames: number;
  /** expectedDisplayTime minus the frame callback's timestamp: the compositor's lead. */
  displayLeadMs: number;
}

export class VideoSync {
  readonly opts: VideoSyncOptions;
  controllerDriftMs = NaN;
  presentedDriftMs = NaN;
  /** Correction pulses started (each is one playbackRate change away from 1 and back). */
  rateNudges = 0;
  hardSeeks = 0;
  /** Learned seek latency (ms, moving average). */
  seekLatencyMs = 50;
  /** Learned delay between play() and the video clock running (ms, moving average). */
  playLatencyMs = 25;
  /** Called for every composited video frame while video and audio are playing. */
  onPresentedFrame: ((f: PresentedFrame) => void) | null = null;

  private seeking = false;
  private seekStartedAt = 0;
  /** Video position (ms) we are parked at, waiting for the audio to catch up. */
  private parkedAtMs: number | null = null;
  /** End of the running correction pulse (performance.now() ms), 0 = none. */
  private pulseUntil = 0;
  /** Samples before this time are ignored. */
  private settleUntil = 0;
  private window: number[] = [];
  private windowStart = 0;
  private lastFrameAt = 0;
  /** Video frame duration estimate (ms), from consecutive presented frames. */
  frameMs = 1000 / 30;
  private lastMediaMs = NaN;
  private mediaDts = new Float64Array(60);
  private mediaDtIndex = 0;
  private lastPresented = -1;
  private filteredCtlMs = 0;
  private lastUpdateAt = 0;
  /** Display refresh interval estimate (ms), from update() cadence. */
  vsyncMs = 1000 / 60;
  private frameDts = new Float64Array(120);
  private frameDtIndex = 0;
  /** Set after play() from a parked position; the first drift sample calibrates playLatencyMs. */
  private calibratePlay = false;
  private frameCallbackId = 0;
  private disposed = false;

  constructor(
    readonly video: HTMLVideoElement,
    private readonly clock: SongClock,
    opts: Partial<VideoSyncOptions> = {},
  ) {
    this.opts = { ...defaultVideoSyncOptions, ...opts };
    video.muted = true;
    video.addEventListener("seeked", this.onSeeked);
    this.frameCallbackId = video.requestVideoFrameCallback(this.onFrame);
  }

  dispose(): void {
    this.disposed = true;
    this.video.removeEventListener("seeked", this.onSeeked);
    this.video.cancelVideoFrameCallback(this.frameCallbackId);
  }

  /** True when the display refresh is an integer multiple of the video frame rate (±3 %). */
  get cadenceLocked(): boolean {
    const ratio = this.frameMs / this.vsyncMs;
    return Math.round(ratio) >= 1 && Math.abs(ratio - Math.round(ratio)) < 0.03;
  }

  /** Target video position (ms) for a song time. */
  targetMs(songMs: number): number {
    return songMs + this.opts.videoGapMs;
  }

  /** Call once per animation frame. */
  update(perfNow: number = performance.now()): void {
    const v = this.video;
    const dt = perfNow - this.lastUpdateAt;
    this.lastUpdateAt = perfNow;
    // Refresh interval: median of recent frame intervals (a mean would be pulled up by the
    // occasional missed vsync and misjudge cadence locking).
    if (dt > 4 && dt < 50) {
      this.frameDts[this.frameDtIndex++ % this.frameDts.length] = dt;
      if (this.frameDtIndex % 60 === 0) {
        const sorted = this.frameDts.filter((x) => x > 0).sort((x, y) => x - y);
        this.vsyncMs = sorted[sorted.length >> 1];
      }
    }
    if (v.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const target = this.targetMs(this.clock.songTimeMs(perfNow));
    const durationMs = v.duration * 1000;

    // Song paused, before the video starts or after it ends: hold the matching frame.
    if (!this.clock.playing || target < 0 || target >= durationMs) {
      if (!v.paused) v.pause();
      this.endPulse();
      this.parkedAtMs = null;
      const hold = Math.min(Math.max(target, 0), durationMs);
      if (!this.seeking && Math.abs(v.currentTime * 1000 - hold) > 40) this.seek(hold);
      this.controllerDriftMs = NaN;
      return;
    }
    if (this.seeking) return;

    if (v.paused) {
      if (this.parkedAtMs === null || this.parkedAtMs - target > this.seekAheadMs() + 500 || this.parkedAtMs < target) {
        this.parkAhead(target); // not parked yet, or parked for a position the song left
      } else if (target >= this.parkedAtMs - this.playLatencyMs) {
        this.parkedAtMs = null;
        this.calibratePlay = true;
        this.settle(perfNow);
        void v.play().catch(() => {});
      }
      return;
    }

    // currentTime is live, so compare it with the song time *now* rather than at frame start.
    const drift = v.currentTime * 1000 - this.targetMs(this.clock.songTimeMs());
    this.controllerDriftMs = drift;
    if (Math.abs(drift) > this.opts.hardThresholdMs) {
      this.hardSeeks++;
      this.parkAhead(target);
      return;
    }
    if (this.pulseUntil && perfNow >= this.pulseUntil) this.endPulse(perfNow);

    // Fallback without frame callbacks: steer on currentTime with a wide deadband.
    this.filteredCtlMs += (drift - this.filteredCtlMs) * 0.05;
    if (!this.pulseUntil && perfNow > this.settleUntil && perfNow - this.lastFrameAt > 1000) {
      if (Math.abs(this.filteredCtlMs) > 40) this.startPulse(this.filteredCtlMs, perfNow);
    }
  }

  private settle(now: number): void {
    this.settleUntil = now + this.opts.settleMs;
    this.window = [];
  }

  /** Starts a pulse that removes `errorMs` (positive: video ahead). */
  private startPulse(errorMs: number, now: number): void {
    const r = this.opts.correctionRate;
    this.video.playbackRate = errorMs > 0 ? 1 - r : 1 + r;
    this.pulseUntil = now + Math.min(3000, Math.abs(errorMs) / r);
    this.rateNudges++;
    this.window = [];
  }

  private endPulse(now: number = performance.now()): void {
    if (this.video.playbackRate !== 1) this.video.playbackRate = 1;
    if (!this.pulseUntil) return;
    this.pulseUntil = 0;
    this.filteredCtlMs = 0;
    this.settle(now);
  }

  private seekAheadMs(): number {
    return Math.max(this.opts.minSeekAheadMs, 1.5 * this.seekLatencyMs + 30);
  }

  private parkAhead(targetMs: number): void {
    this.video.pause();
    this.parkedAtMs = targetMs + this.seekAheadMs();
    this.calibratePlay = false;
    this.seek(this.parkedAtMs);
  }

  private seek(ms: number): void {
    this.seeking = true;
    this.seekStartedAt = performance.now();
    this.pulseUntil = 0;
    this.filteredCtlMs = 0;
    this.window = [];
    this.video.playbackRate = 1;
    this.video.currentTime = Math.max(0, ms) / 1000;
  }

  private onSeeked = (): void => {
    if (!this.seeking) return;
    this.seeking = false;
    const took = performance.now() - this.seekStartedAt;
    this.seekLatencyMs = Math.min(1000, this.seekLatencyMs * 0.7 + took * 0.3);
  };

  private onFrame = (now: DOMHighResTimeStamp, meta: VideoFrameCallbackMetadata): void => {
    if (this.disposed) return;
    this.frameCallbackId = this.video.requestVideoFrameCallback(this.onFrame);
    if (!this.clock.playing || this.seeking || this.video.paused) return;
    this.lastFrameAt = now;
    if (meta.presentedFrames === this.lastPresented + 1 && Number.isFinite(this.lastMediaMs)) {
      const d = meta.mediaTime * 1000 - this.lastMediaMs;
      if (d > 4 && d < 120) {
        this.mediaDts[this.mediaDtIndex++ % this.mediaDts.length] = d;
        if (this.mediaDtIndex % 30 === 0) {
          const sorted = this.mediaDts.filter((x) => x > 0).sort((x, y) => x - y);
          this.frameMs = sorted[sorted.length >> 1];
        }
      }
    }
    this.lastPresented = meta.presentedFrames;
    this.lastMediaMs = meta.mediaTime * 1000;
    const songAtDisplay = this.clock.songTimeMs(meta.expectedDisplayTime);
    const drift = meta.mediaTime * 1000 - this.targetMs(songAtDisplay);
    this.presentedDriftMs = drift;
    this.onPresentedFrame?.({
      driftMs: drift,
      mediaTimeMs: meta.mediaTime * 1000,
      expectedDisplayTime: meta.expectedDisplayTime,
      presentedFrames: meta.presentedFrames,
      displayLeadMs: meta.expectedDisplayTime - now,
    });

    const centre = -this.vsyncMs / 2;
    if (this.calibratePlay) {
      // First frame after starting from a parked position: late by X => start X earlier next time.
      this.calibratePlay = false;
      this.playLatencyMs = Math.min(100, Math.max(0, this.playLatencyMs - (drift - centre) * 0.5));
      return;
    }
    if (this.pulseUntil || now < this.settleUntil) return;
    if (this.window.length === 0) this.windowStart = now;
    this.window.push(drift);
    if (now - this.windowStart < this.opts.windowMs || this.window.length < this.opts.minSamples) return;
    const sorted = this.window.sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    this.window = [];
    // Allowed deviation around the band centre. Normally half a refresh plus a tolerance.
    // But when the display rate is an integer multiple of the video rate, give or take a
    // fraction of a percent (29.97 or 30 fps on a 60 Hz display), Chromium locks a fixed
    // cadence (2:2) and lets the small rate mismatch accumulate until it repeats or drops a
    // frame at about half a frame of drift: the presented drift legitimately saw-tooths over
    // one frame duration. Correcting inside that range fights the cadence; that was the
    // hunting seen in the spike. So in that case the band is half a frame wider.
    const halfWidth = this.cadenceLocked
      ? Math.max(this.opts.toleranceMs, this.frameMs / 2 + this.vsyncMs / 2)
      : this.vsyncMs / 2 + this.opts.toleranceMs;
    if (Math.abs(median - centre) > halfWidth) this.startPulse(median - centre, now);
  };
}
