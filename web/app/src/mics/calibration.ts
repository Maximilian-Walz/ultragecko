/**
 * Automatic latency calibration. Plays the tone sequence of calibration-schedule.ts
 * through the speakers *as a song* (an AudioEngine with a generated buffer), so the
 * tones have song times exactly like notes do; every open mic hears them, and its frames
 * go through the same timestamp conversion as when singing. The offset between where a
 * tone shows up in a mic's frames and its song time is therefore exactly what scoring
 * needs to subtract: speakers/TV delay, acoustic path and any capture latency the
 * browser did not report, for local mics and phones alike.
 *
 * Per burst, the moment the burst's pitch class starts is located and compared with the
 * burst's start. Only the start: a room's echo keeps a tone ringing for several 100 ms, so
 * its end, length and centre say more about the room than about the delay. The result is
 * the median over bursts; the spread is 1.4826 × the median absolute deviation (≈ σ for
 * normal noise). It is only applied when at least 9 of 12 tones were heard and the spread
 * is at most 10 ms.
 */
import { AudioEngine } from "../playback/audio-engine";
import type { MicManager } from "./manager";
import {
  BURSTS,
  CALIBRATION_MS,
  SEARCH_AFTER_MS,
  SEARCH_BEFORE_MS,
  burstSample,
  type Burst,
} from "./calibration-schedule";
import { SILENCE_LEVEL, type MicFrame } from "./types";

export const MIN_HEARD = 9;
export const MAX_SPREAD_MS = 10;
/**
 * The detector reports a tone from a partly filled analysis window on, a little before the
 * tone's start (1–11 ms in simulated rooms, dry to echoing).
 */
const ONSET_LEAD_MS = 6;
/** A tone starts where most frames of the next ONSET_MS are at its pitch. */
const ONSET_MS = 80;
const ONSET_FRAMES = 5;
const ONSET_SHARE = 0.7;

export interface CalibrationResult {
  key: string;
  /** Median offset (ms): positive = frames are later than the sound was played. */
  offsetMs: number;
  spreadMs: number;
  heard: number;
  total: number;
  /** Per-burst offsets (NaN = not heard). */
  offsets: number[];
  ok: boolean;
  /** Why it was not applied. */
  reason: string | null;
}

export interface TimedFrame {
  songMs: number;
  midi: number | null;
  /** RMS level, for telling a quiet mic from a noisy room. */
  level?: number;
}

/** Locates each burst in a mic's frames (song time) and summarises the offsets. */
export function estimate(key: string, frames: TimedFrame[], bursts: Burst[] = BURSTS): CalibrationResult {
  const sorted = [...frames].sort((a, b) => a.songMs - b.songMs);
  const offsets = bursts.map((b) => burstOffset(sorted, b));
  const found = offsets.filter((o) => Number.isFinite(o));
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const total = bursts.length;
  if (found.length === 0) {
    const reason = sorted.length === 0 ? "No test tone arrived: this microphone sent no sound." : `No test tone was heard. ${advice(sorted)}`;
    return { key, offsetMs: NaN, spreadMs: NaN, heard: 0, total, offsets, ok: false, reason };
  }
  const med = median(found);
  const spread = 1.4826 * median(found.map((o) => Math.abs(o - med)));
  let reason: string | null = null;
  if (found.length < MIN_HEARD) reason = `Heard only ${found.length} of ${total} test tones. ${advice(sorted)}`;
  else if (spread > MAX_SPREAD_MS) reason = `The tones arrived inconsistently (spread ±${spread.toFixed(0)} ms). ${
      key.startsWith("phone") ? "This phone's Wi-Fi connection is unstable; move closer to the router and try again." : "Try again in a quieter room."
    }`;
  return { key, offsetMs: med, spreadMs: spread, heard: found.length, total, offsets, ok: reason === null, reason };
}

/** What to do about missed tones: too quiet at this mic, or drowned out. */
function advice(sorted: TimedFrame[]): string {
  const levels = (fs: TimedFrame[]) => fs.flatMap((f) => (f.level === undefined ? [] : [f.level])).sort((a, b) => a - b);
  const all = levels(sorted);
  const loud = all[Math.floor(all.length * 0.9)] ?? 0;
  // Before the first tone there is only the room.
  const before = levels(sorted.filter((f) => f.songMs < BURSTS[0].startMs - 100));
  const room = before[before.length >> 1] ?? 0;
  return loud >= SILENCE_LEVEL && room > loud / 3
    ? "The room is too loud; try again while nobody talks."
    : "Too quiet here; turn the volume up or hold the mic closer to the speakers.";
}

function burstOffset(frames: TimedFrame[], b: Burst): number {
  const from = b.startMs - SEARCH_BEFORE_MS;
  const to = b.startMs + b.durMs + SEARCH_AFTER_MS;
  const near = frames.filter((f) => f.songMs >= from && f.songMs <= to);
  const match = (f: TimedFrame) => f.midi !== null && pitchClassDistance(f.midi, b.midi) <= 0.6;
  for (const [i, f] of near.entries()) {
    if (!match(f)) continue;
    let hits = 0;
    let n = 0;
    for (let j = i; j < near.length && near[j].songMs < f.songMs + ONSET_MS; j++, n++) if (match(near[j])) hits++;
    if (hits >= ONSET_FRAMES && hits >= n * ONSET_SHARE) return f.songMs + ONSET_LEAD_MS - b.startMs;
  }
  return NaN;
}

function pitchClassDistance(a: number, b: number): number {
  const d = (((a - b) % 12) + 12) % 12;
  return Math.min(d, 12 - d);
}

/** The calibration recording at the context's sample rate. */
export function renderCalibration(ctx: BaseAudioContext): AudioBuffer {
  const sr = ctx.sampleRate;
  const buf = ctx.createBuffer(1, Math.ceil((CALIBRATION_MS / 1000) * sr), sr);
  const data = buf.getChannelData(0);
  for (const b of BURSTS) {
    const s0 = Math.round((b.startMs / 1000) * sr);
    const n = Math.round((b.durMs / 1000) * sr);
    for (let i = 0; i < n && s0 + i < data.length; i++) data[s0 + i] = 0.6 * burstSample(b, i / sr);
  }
  return buf;
}

export interface CalibrationRun {
  /** Resolves with one result per key in `expect`. */
  done: Promise<CalibrationResult[]>;
  /** 0..1. */
  progress(): number;
  cancel(): void;
}

/**
 * Plays the tones and measures the mics in `expect` at once. `atCtxTime` schedules the start
 * (automated tests align it with a fake microphone's recording).
 */
export function runCalibration(manager: MicManager, expect: string[], atCtxTime?: number): CalibrationRun {
  const engine = new AudioEngine(manager.ctx);
  engine.loadBuffer(renderCalibration(manager.ctx));
  const frames = new Map<string, TimedFrame[]>();
  for (const k of expect) frames.set(k, []);
  const unsub = manager.subscribeAll((key, batch: MicFrame[]) => {
    const list = frames.get(key);
    if (!list) return;
    for (const f of batch) {
      const songMs = engine.songMsAtCtx(f.refCtx);
      if (songMs !== null) list.push({ songMs, midi: f.midi, level: f.level });
    }
  });
  let cancelled = false;
  let startedAt = 0;
  const done = (async () => {
    try {
      await engine.play(0, atCtxTime);
      startedAt = performance.now() + Math.max(0, ((atCtxTime ?? 0) - manager.ctx.currentTime) * 1000);
      // Play to the end, plus time for late phone frames.
      while (!cancelled && (engine.playing || performance.now() < startedAt + CALIBRATION_MS + 600)) {
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      // Also when play() fails: no frame subscription and no sound may outlive the run.
      unsub();
      engine.stop();
    }
    if (cancelled) return [];
    return [...frames].map(([key, list]) => estimate(key, list));
  })();
  return {
    done,
    progress: () => (startedAt ? Math.min(1, (performance.now() - startedAt) / (CALIBRATION_MS + 600)) : 0),
    cancel: () => {
      cancelled = true;
      engine.stop();
    },
  };
}
