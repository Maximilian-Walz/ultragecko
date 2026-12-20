/**
 * Automatic latency calibration. Plays the tone sequence of calibration-schedule.ts
 * through the speakers *as a song* (an AudioEngine with a generated buffer), so the
 * tones have song times exactly like notes do; every open mic hears them, and its frames
 * go through the same timestamp conversion as when singing. The offset between where a
 * tone shows up in a mic's frames and its song time is therefore exactly what scoring
 * needs to subtract: speakers/TV delay, acoustic path and any capture latency the
 * browser did not report, for local mics and phones alike.
 *
 * Per burst, the longest run of frames at the burst's pitch class is located and its
 * centre compared with the burst's centre (centres, not onsets: the detector's
 * onset and release delays mostly cancel). The result is the median over bursts; the
 * spread is 1.4826 × the median absolute deviation (≈ σ for normal noise). It is only
 * applied when at least 9 of 12 tones were heard and the spread is at most 10 ms.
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
import type { MicFrame } from "./types";

export const MIN_HEARD = 9;
export const MAX_SPREAD_MS = 10;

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
    return { key, offsetMs: NaN, spreadMs: NaN, heard: 0, total, offsets, ok: false, reason: "No test tone was heard." };
  }
  const med = median(found);
  const spread = 1.4826 * median(found.map((o) => Math.abs(o - med)));
  let reason: string | null = null;
  if (found.length < MIN_HEARD) reason = `Heard only ${found.length} of ${total} test tones; turn the volume up or hold the mic closer.`;
  else if (spread > MAX_SPREAD_MS) reason = `The tones arrived inconsistently (spread ±${spread.toFixed(0)} ms); try a quieter room.`;
  return { key, offsetMs: med, spreadMs: spread, heard: found.length, total, offsets, ok: reason === null, reason };
}

function burstOffset(frames: TimedFrame[], b: Burst): number {
  const from = b.startMs - SEARCH_BEFORE_MS;
  const to = b.startMs + b.durMs + SEARCH_AFTER_MS;
  let best: { a: number; z: number; n: number } | null = null;
  let run: { a: number; z: number; n: number } | null = null;
  for (const f of frames) {
    if (f.songMs < from) continue;
    if (f.songMs > to) break;
    const match = f.midi !== null && pitchClassDistance(f.midi, b.midi) <= 0.6;
    if (match && run && f.songMs - run.z <= 30) {
      run.z = f.songMs;
      run.n++;
    } else if (match) {
      run = { a: f.songMs, z: f.songMs, n: 1 };
    }
    if (run && (!best || run.n > best.n)) best = { ...run };
    if (!match && run && f.songMs - run.z > 30) run = null;
  }
  if (!best) return NaN;
  const len = best.z - best.a;
  if (len < b.durMs * 0.4 || len > b.durMs + 150) return NaN;
  return (best.a + best.z) / 2 - (b.startMs + b.durMs / 2);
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
  /** Resolves with one result per mic that sent frames (and every key in `expect`). */
  done: Promise<CalibrationResult[]>;
  /** 0..1. */
  progress(): number;
  cancel(): void;
}

/**
 * Plays the tones and measures every mic at once. `atCtxTime` schedules the start
 * (automated tests align it with a fake microphone's recording).
 */
export function runCalibration(manager: MicManager, expect: string[], atCtxTime?: number): CalibrationRun {
  const engine = new AudioEngine(manager.ctx);
  engine.loadBuffer(renderCalibration(manager.ctx));
  const frames = new Map<string, TimedFrame[]>();
  for (const k of expect) frames.set(k, []);
  const unsub = manager.subscribeAll((key, batch: MicFrame[]) => {
    let list = frames.get(key);
    if (!list) frames.set(key, (list = []));
    for (const f of batch) {
      const songMs = engine.songMsAtCtx(f.refCtx);
      if (songMs !== null) list.push({ songMs, midi: f.midi });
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
