import type { SongClock } from "./audio-engine";

let sharedCtx: AudioContext | null = null;

/** One AudioContext for the whole app (contexts are expensive and browsers cap their number). */
export function audioContext(): AudioContext {
  sharedCtx ??= new AudioContext({ latencyHint: "interactive" });
  return sharedCtx;
}

/**
 * Render context time (s) of the sample that is audible at `perfNow` (a
 * performance.now() time, past or present). getOutputTimestamp() pairs the audible
 * context time with performance.now() and accounts for the output latency; without it,
 * fall back to currentTime minus the reported latencies.
 */
export function audibleCtxAtPerf(ctx: AudioContext, perfNow: number): number {
  const ts = ctx.getOutputTimestamp?.();
  if (ts && ts.contextTime !== undefined && ts.performanceTime) {
    return ts.contextTime + (perfNow - ts.performanceTime) / 1000;
  }
  const outputLatency = (ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0;
  return ctx.currentTime - (ctx.baseLatency ?? 0) - outputLatency - (performance.now() - perfNow) / 1000;
}

/**
 * The song clock shifted for display: visuals (notes, lyrics, video) are drawn for
 * `audio time + offset`. The offset is the user's A/V calibration (TV latency is invisible
 * to the browser). Scoring must use the unshifted audio clock.
 */
export class OffsetClock implements SongClock {
  constructor(
    private readonly base: SongClock,
    private readonly offsetMs: () => number,
  ) {}

  songTimeMs(perfNow?: number): number {
    return this.base.songTimeMs(perfNow) + this.offsetMs();
  }

  get playing(): boolean {
    return this.base.playing;
  }
}
