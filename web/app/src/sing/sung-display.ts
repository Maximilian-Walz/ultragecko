/**
 * What the lanes draw for a player's singing: built straight from the newest pitch frames,
 * separately from scoring.
 *
 * Why not draw the scorer's segments: they are per beat and only exist for beats the scorer
 * has seen frames for (provisional) or decided (`max_lateness_ms` + slack later), so the
 * fill advanced in whole-beat steps behind the cursor, and the provisional bars were
 * re-evaluated every frame (octave folding and hit/miss of a beat flipping as frames
 * arrived), which made them jump. Here:
 *
 *  - Geometry comes from the frames: one bar per run of voiced frames on a note, grown as
 *    frames arrive; its open end is drawn up to the cursor while the voice is fresh, so the
 *    leading edge sits at the cursor instead of trailing by the frames' delivery delay
 *    (measured continuously: detector window, audio pipeline, phone batching). When the
 *    voice stops, the bar keeps the length it was drawn with (no retraction).
 *  - Vertical position is stable: the pitch is median-smoothed, folded to the target's
 *    octave with hysteresis, drawn on the note's row when within the difficulty's
 *    tolerance, else on a whole-semitone row (with hysteresis) relative to the note;
 *    in a note's first 120 ms (scoops) its first bar moves to the settled row instead of
 *    leaving a stub on a wrong row.
 *  - Scoring only colours what is drawn: once the scorer has decided a bar's beats, the
 *    bar shows the scorer's verdict (hit/miss); before that an estimate from the same
 *    tolerance. Scoring results are untouched.
 */
import type { Note, Track } from "./chart";
import type { PitchSample, SungSegment } from "./players";

/** Median window of the display pitch. */
const SMOOTH_MS = 70;
/** A bar continues over unvoiced gaps shorter than this (detector dropouts). */
const BRIDGE_MS = 90;
/** Semitones beyond the rounding boundary before a miss changes row / a bar changes octave. */
const HYSTERESIS = 0.35;
/** Onset of a note: within this long its first bar may still change row (scoops, detector lag). */
const ONSET_MS = 120;
/** Keep bars this long (the lane only shows the current line). */
const KEEP_MS = 30_000;

interface Bar extends SungSegment {
  note: Note;
  /** Display row offset from the note (semitones), 0 when on the note. */
  row: number;
  /** Octave shift applied to the sung pitch for this bar. */
  octave: number;
  /** Estimated hit (within tolerance) before the scorer decides. */
  estHit: boolean;
  /** End drawn in the last frame (with the extension to the cursor). */
  drawnEnd: number;
  /** Song time of the newest frame in the bar (the bar's end before extension). */
  lastFrameMs: number;
}

export class SungDisplay {
  private bars: Bar[] = [];
  private open: Bar | null = null;
  private recent: { t: number; midi: number }[] = [];
  /** Note the smoothing window belongs to (a new note starts a new window). */
  private recentNote: Note | null = null;
  private noteVoicedSince = 0;
  private lastVoicedMs = -Infinity;
  /** Smoothed delay between the cursor and the newest frame when it arrives. */
  private lagMs: number;

  constructor(
    private readonly track: Track,
    /** Semitones (pitch-dot.ts `toleranceOf`). */
    private readonly tolerance: number,
    private readonly latencyMs: number,
    phone: boolean,
    private readonly silenceLevel: number,
  ) {
    this.lagMs = phone ? 80 : 40;
  }

  /** How far the open bar may be drawn ahead of its newest frame. */
  private get maxExtendMs(): number {
    return Math.min(450, this.lagMs * 1.25 + 60);
  }

  /**
   * Adds new frames (song time of the audio clock, before the mic's latency offset).
   * `displayMs`: the cursor's song time now, to measure how late frames arrive.
   */
  push(samples: PitchSample[], displayMs?: number): void {
    for (const s of samples) this.add(s.songMs - this.latencyMs, s.midi, s.level);
    const last = samples[samples.length - 1];
    if (last && displayMs !== undefined) {
      const lag = displayMs - (last.songMs - this.latencyMs);
      if (lag > -200 && lag < 1000) this.lagMs = this.lagMs * 0.9 + Math.max(0, lag) * 0.1;
    }
  }

  /** Drops bars after `ms` (seeking back). */
  clearAfter(ms: number): void {
    this.bars = this.bars.filter((b) => b.startMs < ms);
    for (const b of this.bars) if (b.endMs > ms || b.drawnEnd > ms) b.endMs = b.lastFrameMs = b.drawnEnd = Math.min(b.endMs, ms);
    this.open = null;
    this.recent = [];
  }

  /**
   * Bars to draw at display time `t`. `decided`: the scorer's decided segments (colour
   * only); `decidedUntil`: song time before which the scorer has decided.
   */
  segments(t: number, decided: SungSegment[], decidedUntil: number): SungSegment[] {
    // Drop old bars.
    if (this.bars.length > 400) this.bars = this.bars.filter((b) => b.endMs > t - KEEP_MS);
    const out: SungSegment[] = [];
    let di = 0;
    for (const b of this.bars) {
      let end = b.endMs;
      // The open bar reaches the cursor while the voice is fresh (frames lag the cursor by
      // the detector window and, for phones, network batching).
      if (b === this.open && t > end && t - b.lastFrameMs <= this.maxExtendMs) end = Math.min(t, b.note.endMs);
      // A bar never gets shorter than it was drawn (when the voice stops, frames tell late).
      end = Math.max(end, b.drawnEnd);
      b.drawnEnd = end;
      // Scorer's verdict once decided: overlap-weighted over the decided segments.
      let hit = b.estHit;
      if (b.endMs <= decidedUntil) {
        while (di < decided.length && decided[di].endMs <= b.startMs) di++;
        let yes = 0;
        let no = 0;
        for (let k = di; k < decided.length && decided[k].startMs < b.endMs; k++) {
          const d = decided[k];
          const ov = Math.min(d.endMs, b.endMs) - Math.max(d.startMs, b.startMs);
          if (ov > 0) (d.hit ? (yes += ov) : (no += ov));
        }
        if (yes + no > 0) hit = yes >= no;
      }
      out.push({ startMs: b.startMs, endMs: end, midi: b.midi, lanePitch: b.lanePitch, hit, golden: b.golden });
    }
    return out;
  }

  private add(t: number, midi: number | null, level: number): void {
    const voiced = midi !== null && Number.isFinite(midi) && level >= this.silenceLevel;
    const note = voiced ? noteAt(this.track, t) : null;
    if (!voiced || !note || note.kind === "freestyle") {
      // Short dropouts inside a note are bridged; otherwise the bar ends.
      if (this.open && (t - this.lastVoicedMs > BRIDGE_MS || (note && note !== this.open.note) || t >= this.open.note.endMs)) this.close();
      if (!voiced) this.recent = [];
      return;
    }
    this.lastVoicedMs = t;
    if (note !== this.recentNote) {
      this.recent = [];
      this.recentNote = note;
      this.noteVoicedSince = t;
    }
    // Median over the last SMOOTH_MS of voiced frames.
    this.recent.push({ t, midi: midi! });
    while (this.recent.length && this.recent[0].t < t - SMOOTH_MS) this.recent.shift();
    const sorted = this.recent.map((r) => r.midi).sort((a, b) => a - b);
    const m = sorted[Math.floor(sorted.length / 2)];

    const target = note.pitch + 60;
    const bar = this.open && this.open.note === note ? this.open : null;
    // Octave nearest the target, sticky within a bar.
    let octave = Math.round((target - m) / 12) * 12;
    if (bar && octave !== bar.octave && Math.abs(m + bar.octave - target) < 6 + HYSTERESIS * 2) octave = bar.octave;
    const diff = m + octave - target;
    const edge = this.tolerance + 0.5;
    const prevRow = bar?.row ?? null;
    let row: number;
    if (Math.abs(diff) < edge) row = 0;
    else {
      // A limit below half a semitone: a miss is never drawn on the note.
      row = Math.round(diff) || Math.sign(diff);
      // Hysteresis: keep the previous row while the pitch is near its boundary.
      if (prevRow !== null && prevRow !== row && prevRow !== 0 && Math.abs(diff - prevRow) < 0.5 + HYSTERESIS) row = prevRow;
      if (prevRow === 0 && Math.abs(diff) < edge + Math.min(HYSTERESIS, edge * 0.7)) row = 0;
    }
    const estHit = row === 0;
    // Onset (scoop into the note, detector still hearing the previous one): the note's first
    // bar may still move to the settled row instead of leaving a stub on a wrong row.
    if (bar && bar.row !== row && t - this.noteVoicedSince < ONSET_MS && bar.startMs <= this.noteVoicedSince) {
      bar.row = row;
      bar.lanePitch = note.lanePitch + row;
      bar.estHit = bar.hit = estHit;
      bar.octave = octave;
    }
    if (bar && bar.row === row && t - bar.lastFrameMs <= BRIDGE_MS) {
      bar.endMs = Math.max(bar.endMs, Math.min(t, note.endMs));
      bar.lastFrameMs = t;
      bar.midi = m + octave;
      return;
    }
    // Row change: the new bar starts where the old one was drawn to (no gap, no overlap).
    const start = Math.max(note.startMs, bar ? Math.max(bar.endMs, bar.drawnEnd) : t);
    const nb: Bar = {
      startMs: start,
      endMs: Math.max(start, Math.min(t, note.endMs)),
      midi: m + octave,
      lanePitch: note.lanePitch + row,
      hit: estHit,
      golden: note.golden,
      note,
      row,
      octave,
      estHit,
      lastFrameMs: t,
      drawnEnd: -Infinity,
    };
    this.bars.push(nb);
    this.open = nb;
  }

  private close(): void {
    this.open = null;
  }
}

/** The note of `track` sounding at `ms` (binary search over lines, then a scan). */
export function noteAt(track: Track, ms: number): Note | null {
  const lines = track.lines;
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid].startMs <= ms) lo = mid;
    else hi = mid - 1;
  }
  for (let li = Math.max(0, lo - 1); li <= Math.min(lines.length - 1, lo + 1); li++) {
    for (const n of lines[li].notes) if (n.startMs <= ms && ms < n.endMs) return n;
  }
  return null;
}
