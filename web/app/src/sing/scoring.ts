/**
 * Scoring on the sing screen: mic frames -> song time -> one `Scorer` (crates/core via
 * @ultragecko/game-wasm) per player -> bars, score and line popups in `PlayerState`.
 *
 * Clocks: frames arrive stamped on the reference clock (mics/types.ts) and are mapped to
 * song time with the engine's playback history (`songMsAtCtx`), never with the display
 * clock (A/V offset) and never by arrival time. The player's mic latency offset is given
 * to the scorer, which subtracts it from every frame. Frames may arrive late and out of
 * order (phones send ~20 ms batches over Wi-Fi); the scorer buffers them and only
 * decides a beat once song time has passed it by `max_lateness_ms`, so arrival order
 * does not change the result.
 */
import { Scorer, SegmentField, type GameSong, type LineResult, type ScoreSummary } from "@ultragecko/game-wasm";
import type { MicManager } from "../mics/manager";
import { SILENCE_LEVEL } from "../mics/types";
import type { AudioEngine } from "../playback/audio-engine";
import type { Strictness } from "../settings";
import { lineWord } from "../theme/ranks";
import type { Track } from "./chart";
import type { MicIndicator, PitchSample, PitchSource, PlayerState, SungSegment } from "./players";
import { NoteRun } from "./streak";
import { noteAt, SungDisplay } from "./sung-display";
import { toleranceOf } from "./pitch-dot";

const STRIDE = SegmentField.Stride;
/**
 * A beat is decided once frames this much newer (song time) have arrived. One microphone's
 * frames come in order (phones: one WebSocket), so this only covers small clock corrections.
 */
export const MAX_LATENESS_MS = 60;
/**
 * How far behind "now" (beyond the mic's latency offset) frames are still expected to
 * arrive when none do: a phone's Wi-Fi may stall. advanceTo() is called with
 * now − offset − slack, so such a beat is decided slack + MAX_LATENESS_MS after it was sung.
 * While frames flow, they decide the beats themselves: each phone's own delay (usually
 * 50–100 ms) plus MAX_LATENESS_MS after singing.
 */
const SLACK_LOCAL_MS = 250;
const SLACK_PHONE_MS = 440;

/** Frames of one mic, converted to song time. */
export class MicPitchSource implements PitchSource {
  private buf: PitchSample[] = [];
  private readonly unsub: () => void;

  /** Frames whose reference time is before `notBeforeCtx` (an earlier run) are dropped. */
  constructor(manager: MicManager, key: string, engine: AudioEngine, notBeforeCtx: number) {
    this.unsub = manager.subscribe(key, (frames) => {
      for (const f of frames) {
        if (f.refCtx < notBeforeCtx) continue;
        const songMs = engine.songMsAtCtx(f.refCtx);
        if (songMs !== null) this.buf.push({ songMs, midi: f.midi, level: f.level });
      }
    });
  }

  drain(): PitchSample[] {
    const out = this.buf;
    this.buf = [];
    return out;
  }

  dispose(): void {
    this.unsub();
  }
}

export interface ScoringOptions extends Strictness {
  /** The mic's calibrated latency offset (ms). */
  latencyMs: number;
  phone: boolean;
}

export class PlayerScoring {
  readonly scorer: Scorer;
  /** All line results so far, in completion order. */
  readonly lines: LineResult[] = [];
  private readonly slackMs: number;
  private segBuf = new Float64Array(STRIDE * 128);
  private batch = new Float64Array(3 * 256);
  private decided = 0;
  /** Mic frames inside the player's notes, and how many of them were voiced (results: "Hibernating"). */
  noteFrames = 0;
  voicedNoteFrames = 0;
  /** Display bars (geometry from frames; colour from decisions). Not used for scoring. */
  readonly display: SungDisplay;
  /** Scored notes hit in a row (the lane gecko's streak pose). */
  private readonly noteRun: NoteRun;

  constructor(
    song: GameSong,
    voiceNumber: number,
    private readonly track: Track,
    readonly opts: ScoringOptions,
  ) {
    this.scorer = new Scorer(song, voiceNumber, {
      difficulty: opts.difficulty,
      tolerance_cents: opts.cents,
      latency_ms: opts.latencyMs,
      max_lateness_ms: MAX_LATENESS_MS,
    });
    this.slackMs = opts.phone ? SLACK_PHONE_MS : SLACK_LOCAL_MS;
    this.display = new SungDisplay(track, toleranceOf(opts), opts.latencyMs, opts.phone, SILENCE_LEVEL);
    this.noteRun = new NoteRun(track);
  }

  /**
   * Feeds new samples, advances to `songNowMs` (engine clock) and refreshes the player.
   * `displayMs`: song time the frame is drawn for (the lane's cursor).
   */
  update(p: PlayerState, songNowMs: number | null, now: number, displayMs: number = songNowMs ?? 0): void {
    const samples = p.pitchSource?.drain() ?? [];
    this.display.push(samples, displayMs);
    for (const s of samples) {
      if (!noteAt(this.track, s.songMs)) continue;
      this.noteFrames++;
      if (s.midi !== null && s.level >= SILENCE_LEVEL) this.voicedNoteFrames++;
    }
    if (samples.length) {
      if (this.batch.length < samples.length * 3) this.batch = new Float64Array(samples.length * 3 * 2);
      let i = 0;
      for (const s of samples) {
        this.batch[i++] = s.songMs;
        this.batch[i++] = s.midi ?? NaN;
        this.batch[i++] = s.level;
      }
      this.scorer.pushBatch(this.batch.subarray(0, i));
    }
    if (songNowMs !== null) this.scorer.advanceTo(songNowMs - this.opts.latencyMs - this.slackMs);
    this.readSegments(p);
    p.provisional = this.toSegments(this.scorer.provisionalSegments(), 0, Infinity);
    p.display = this.display.segments(displayMs, p.sung, this.scorer.decidedUntilMs);
    p.score = this.scorer.total;
    p.run = this.noteRun.update(p.sung, this.scorer.decidedUntilMs);
    const n = this.scorer.lineResultCount;
    if (n > this.lines.length) {
      for (const r of this.scorer.lineResultsSince(this.lines.length)) {
        this.lines.push(r);
        if (r.max_units > 0) p.lineResults.set(r.line, { perfection: r.perfection, rating: r.rating });
        p.popups.push({ text: lineWord(r.rating), rating: r.rating, born: now });
      }
      if (p.popups.length > 3) p.popups.splice(0, p.popups.length - 3);
    }
  }

  /** Decided segments; the last one may still grow, so re-read from the last known one. */
  private readSegments(p: PlayerState): void {
    const count = this.scorer.segmentCount;
    let from = Math.max(0, this.decided - 1);
    if (count === 0) return;
    p.sung.length = from;
    while (from < count) {
      const n = this.scorer.writeSegments(from, this.segBuf);
      if (n === 0) break;
      p.sung.push(...this.toSegments(this.segBuf, 0, n));
      from += n;
    }
    this.decided = count;
  }

  private toSegments(arr: Float64Array, first: number, count: number): SungSegment[] {
    const out: SungSegment[] = [];
    const n = Math.min(count, Math.floor(arr.length / STRIDE));
    for (let i = first; i < n; i++) {
      const o = i * STRIDE;
      const startMs = arr[o + SegmentField.StartMs];
      const midi = arr[o + SegmentField.Midi];
      const kind = arr[o + SegmentField.Kind];
      const note = noteAt(this.track, startMs + 0.5);
      out.push({
        startMs,
        endMs: arr[o + SegmentField.EndMs],
        midi,
        // Relative to the note's own lane position (lines fold wide intervals by octaves).
        lanePitch: note ? note.lanePitch + (midi - (note.pitch + 60)) : midi - 60,
        hit: arr[o + SegmentField.Hit] === 1,
        golden: kind === 1 || kind === 4,
      });
    }
    return out;
  }

  /** Share of mic frames inside notes that carried a voiced pitch (null: no frames at all). */
  voicedShare(): number | null {
    return this.noteFrames ? this.voicedNoteFrames / this.noteFrames : null;
  }

  summary(): ScoreSummary {
    return this.scorer.summary();
  }

  finish(): ScoreSummary {
    return this.scorer.finish();
  }

  free(): void {
    this.scorer.free();
  }
}

/**
 * Live indicator state of a player's mic (sofa-readable: is this my lane?). Runs every
 * frame for every player, so it updates `prev` (the player's own indicator) in place.
 */
export function micIndicator(manager: MicManager, key: string | null, prev: MicIndicator, now: number): MicIndicator {
  if (!key) return setIndicator(prev, "none", 0, false, "No mic");
  const info = manager.info(key);
  const live = manager.live(key);
  const label = info?.label ?? key;
  if (!info?.connected || !live || now - live.lastFrameAt > 1000) {
    return setIndicator(prev, "lost", 0, false, info?.kind === "phone" ? "Phone disconnected" : "No mic signal");
  }
  const db = 20 * Math.log10(Math.max(live.level, 1e-6));
  const target = Math.max(0, Math.min(1, (db + 60) / 50));
  // Fast attack, slower release: readable from across the room.
  const level = target > prev.level ? target : prev.level * 0.85 + target * 0.15;
  const voice = live.midi !== null && now - live.lastSoundAt < 250 && live.level >= SILENCE_LEVEL;
  const silent = now - live.lastSoundAt > 4000;
  return setIndicator(prev, silent ? "silent" : "ok", level, voice, label);
}

function setIndicator(m: MicIndicator, status: MicIndicator["status"], level: number, voice: boolean, label: string): MicIndicator {
  m.status = status;
  m.level = level;
  m.voice = voice;
  m.label = label;
  return m;
}
