/**
 * The live pitch dot on each lane's playhead (Settings: "Pitch dot"): where the voice is
 * right now, also during intros and breaks, so singers can find their starting tone.
 *
 * Separate from scoring and from the sung bars (sung-display.ts): it reads the newest mic
 * frames as they arrive, without the scorer's delay and without the mic's latency offset,
 * and only decides where to draw a dot. Everything here is pure (unit-tested in
 * test/pitch-dot.test.ts) and allocation-free per frame.
 *
 *  - Smoothing (`LivePitch`): each voiced frame is first moved by whole octaves next to the
 *    previous one (the lane folds octaves anyway, so a detector octave error changes
 *    nothing), then a median of the last 3 frames (≈30 ms at the detector's 10 ms hop)
 *    removes single-frame outliers (fifth errors, consonants), then a one-pole filter with
 *    τ = 35 ms, run per drawn frame, glides between values. Phone frames come in ~50 ms
 *    batches: the filter turns the steps into a glide instead of a jump.
 *  - Visibility: whenever the detector hears a pitch, however quiet (it has its own limit,
 *    about −50 dBFS; scoring wants a little more, SILENCE_LEVEL): people hum softly in the
 *    intro to find their note. Shown from the first voiced frame (fade in 30 ms); hidden after 4 unvoiced
 *    frames in a row (≈40 ms of silence) or when no voiced frame arrived for 80 ms (local)
 *    / 200 ms (phones: batching, Wi-Fi), fading out over 80 ms.
 *  - Position (`dotLanePitch`): the reference is the note the scorer would judge the voice
 *    against: the pitched note under the playhead, else the player's next pitched note (pre-
 *    tuning during intros, breaks and between lines). The pitch is folded by octaves to the
 *    one nearest that note (with 0.5 semitone hysteresis at the ±6 boundary) and drawn
 *    relative to it, so the dot sits on the note's tube exactly when the scorer would count
 *    it: every pitch the difficulty accepts (|Δ| < tolerance + 0.5 semitone; the scorer rounds
 *    to semitones) is mapped inside the tube (±0.4 semitone; the tube is ±0.6), a rejected
 *    one starts just outside it (±0.75) and blends back to the true distance over the next
 *    semitone, further out it is the true distance. Positions more than 1.1 semitones
 *    beyond the lane window's outermost rows are clamped there (dimmer, with an arrowhead).
 *  - Position with "Smooth pitch dot" (`trueLanePitch`): the exact pitch, always. It does not
 *    squeeze accepted pitches into the tube and does not move when the next note starts; only
 *    the octave still follows the note, as in scoring.
 */
import type { Difficulty, Strictness } from "../settings";
import { LANE_SEMITONES, type Line, type Note, type Track } from "./chart";

/** Semitones the scorer accepts around the target (crates/core `Difficulty::tolerance`). */
export const TOLERANCE: Record<Difficulty, number> = { easy: 2, medium: 1, hard: 0 };
/**
 * A player's tolerance: a pitch counts within this + 0.5 semitones. A limit in cents has no
 * rounding to a semitone, so it can come to less than 0.
 */
export function toleranceOf(s: Strictness): number {
  return s.cents !== null ? s.cents / 100 - 0.5 : TOLERANCE[s.difficulty];
}
/** One-pole time constant of the dot's movement. */
export const SMOOTH_TAU_MS = 35;
/** Median window (frames) against single-frame detector outliers. */
export const MEDIAN_FRAMES = 3;
/** Unvoiced frames in a row that hide the dot. */
export const UNVOICED_FRAMES = 4;
/** No voiced frame for this long hides the dot (frames stopped). */
export const HOLD_LOCAL_MS = 80;
export const HOLD_PHONE_MS = 200;
/** After this long without a voiced frame a new tone starts afresh (no glide from the old one). */
export const NEW_PHRASE_MS = 250;
export const FADE_IN_MS = 30;
export const FADE_OUT_MS = 80;
/**
 * The dot may go this many semitones past the lane window's outermost note positions (into
 * the lane's padding) before it is clamped: far enough that a rejected pitch next to a note
 * at the window's edge is still drawn off that note's tube (±0.6).
 */
export const EDGE_MARGIN = 1.1;
/** Octave folding keeps its octave this far beyond the ±6 semitone boundary. */
export const OCTAVE_HYSTERESIS = 0.5;
/** Accepted pitches are drawn within this many semitones of the note's centre (the tube: ±0.6). */
export const TUBE_HALF = 0.4;
/** A pitch just outside the tolerance is drawn at least this far out (its centre off the tube). */
export const OUT_OF_TUBE = 0.75;

/** `m` moved by whole octaves to the value nearest `to`. */
export function nearestOctave(m: number, to: number): number {
  return m + Math.round((to - m) / 12) * 12;
}

/**
 * Octave shift (a multiple of 12) that brings `m` nearest `ref`; keeps `prev` (a shift
 * used before, NaN for none) while it stays within 6 + OCTAVE_HYSTERESIS semitones.
 */
export function foldShift(m: number, ref: number, prev: number): number {
  const k = Math.round((ref - m) / 12) * 12;
  if (!Number.isNaN(prev) && prev !== k && Math.abs(m + prev - ref) < 6 + OCTAVE_HYSTERESIS) return prev;
  return k;
}

/**
 * Where a pitch `d` semitones from the reference note is drawn, relative to the note:
 * accepted pitches (|d| < tol + 0.5) inside the tube (±TUBE_HALF), the next semitone from
 * just outside it (OUT_OF_TUBE) blending back to the true distance, beyond that the true
 * distance. Monotonic; the one step, at the tolerance's edge, is the dot leaving the tube.
 */
export function toleranceOffset(d: number, tol: number): number {
  const edge = tol + 0.5;
  const a = Math.abs(d);
  const s = d < 0 ? -1 : 1;
  if (a < edge) return (s * a * TUBE_HALF) / edge;
  if (a <= edge + 1) return s * (OUT_OF_TUBE + (a - edge) * (edge + 1 - OUT_OF_TUBE));
  return d;
}

const pitched = (n: Note) => n.kind === "normal" || n.kind === "golden";

/**
 * The note the voice is judged against at song time `t`: the pitched note sounding at
 * `t`, else the next pitched note of the track (null after the last one).
 */
export function referenceNote(track: Track, t: number): Note | null {
  const lines = track.lines;
  if (lines.length === 0) return null;
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid].startMs <= t) lo = mid;
    else hi = mid - 1;
  }
  // Lines may overlap slightly (malformed files): look one line back too.
  for (let li = Math.max(0, lo - 1); li <= lo; li++) {
    for (const n of lines[li].notes) if (n.startMs <= t && t < n.endMs && pitched(n)) return n;
  }
  for (let li = lo; li < lines.length; li++) {
    for (const n of lines[li].notes) if (n.startMs > t && pitched(n)) return n;
  }
  return null;
}

/** The lane position of `ref` in the window of the displayed `line` (another line's note is folded into it). */
export function refLanePitch(ref: Note, line: Line): number {
  if (line.notes.includes(ref)) return ref.lanePitch;
  return nearestOctave(ref.pitch, line.low + LANE_SEMITONES / 2);
}

export interface DotPlace {
  /** Lane coordinate (as `Note.lanePitch`), clamped to the lane. */
  lane: number;
  /** -1: clamped to the bottom edge, 1: the top edge, 0: inside. */
  edge: number;
  /** The octave shift used (keep for hysteresis). */
  shift: number;
}

/**
 * Where the dot goes in the displayed `line` for smoothed pitch `midi` (MIDI): relative to
 * `ref` (null: no pitched note left, the line's middle is used without tolerance mapping).
 * Writes into `out` (no allocation).
 */
export function dotLanePitch(midi: number, ref: Note | null, line: Line, tol: number, prevShift: number, out: DotPlace): DotPlace {
  let lane: number;
  if (ref) {
    const refMidi = ref.pitch + 60;
    const shift = foldShift(midi, refMidi, prevShift);
    out.shift = shift;
    lane = refLanePitch(ref, line) + toleranceOffset(midi + shift - refMidi, tol);
  } else {
    const centre = line.low + LANE_SEMITONES / 2 + 60;
    const shift = foldShift(midi, centre, prevShift);
    out.shift = shift;
    lane = midi + shift - 60;
  }
  return clampToLane(lane, line, out);
}

/** As `dotLanePitch`, but at the true pitch ("Smooth pitch dot"): only the octave follows `ref`. */
export function trueLanePitch(midi: number, ref: Note | null, line: Line, prevShift: number, out: DotPlace): DotPlace {
  const shift = foldShift(midi - 60, ref ? refLanePitch(ref, line) : line.low + LANE_SEMITONES / 2, prevShift);
  out.shift = shift;
  return clampToLane(midi - 60 + shift, line, out);
}

function clampToLane(lane: number, line: Line, out: DotPlace): DotPlace {
  const lo = line.low - EDGE_MARGIN;
  const hi = line.low + LANE_SEMITONES + EDGE_MARGIN;
  out.edge = lane < lo ? -1 : lane > hi ? 1 : 0;
  out.lane = Math.min(hi, Math.max(lo, lane));
  return out;
}

/**
 * A mic's live pitch for the dot: fed with frames as they arrive (`push`), advanced once
 * per drawn frame (`update`). `value` is the smoothed pitch (MIDI, octave-unwrapped: only
 * its pitch class relative to the reference matters), `alpha` the dot's visibility 0..1.
 */
export class LivePitch {
  value = NaN;
  alpha = 0;
  /** Octave shift of the last drawn position (hysteresis), NaN for none. */
  shift = NaN;
  private target = NaN;
  private readonly med = new Float64Array(MEDIAN_FRAMES);
  private medN = 0;
  private medI = 0;
  private lastRaw = NaN;
  private lastVoicedAt = -Infinity;
  private unvoiced = 0;
  private lastUpdate = NaN;

  constructor(readonly holdMs: number) {}

  /** One frame arrived at `now` (performance.now()). */
  push(midi: number | null, now: number): void {
    if (midi === null || !Number.isFinite(midi)) {
      this.unvoiced++;
      return;
    }
    if (now - this.lastVoicedAt > NEW_PHRASE_MS || Number.isNaN(this.value)) {
      // A new tone: start at it (no glide from wherever the last one ended).
      this.medN = 0;
      this.medI = 0;
      this.lastRaw = midi;
      this.value = NaN;
    }
    const m = nearestOctave(midi, this.lastRaw);
    this.lastRaw = m;
    this.med[this.medI] = m;
    this.medI = (this.medI + 1) % MEDIAN_FRAMES;
    if (this.medN < MEDIAN_FRAMES) this.medN++;
    this.target = median(this.med, this.medN);
    if (Number.isNaN(this.value)) this.value = this.target;
    this.lastVoicedAt = now;
    this.unvoiced = 0;
  }

  /** Whether the dot should be shown at `now` (before fading). */
  voiced(now: number): boolean {
    return !Number.isNaN(this.value) && this.unvoiced < UNVOICED_FRAMES && now - this.lastVoicedAt <= this.holdMs;
  }

  /** Advances smoothing and fading to `now`. */
  update(now: number): void {
    const dt = Number.isNaN(this.lastUpdate) ? 0 : Math.max(0, Math.min(100, now - this.lastUpdate));
    this.lastUpdate = now;
    const on = this.voiced(now);
    if (on && !Number.isNaN(this.target)) this.value += (this.target - this.value) * (1 - Math.exp(-dt / SMOOTH_TAU_MS));
    this.alpha = on ? Math.min(1, this.alpha + dt / FADE_IN_MS) : Math.max(0, this.alpha - dt / FADE_OUT_MS);
    if (!on && this.alpha === 0) this.shift = NaN;
  }

  /** Forget everything (a restart). */
  reset(): void {
    this.value = this.target = this.lastRaw = this.shift = this.lastUpdate = NaN;
    this.alpha = 0;
    this.medN = this.medI = this.unvoiced = 0;
    this.lastVoicedAt = -Infinity;
  }
}

/** Median of the first `n` (1–3) values (no allocation). */
function median(a: Float64Array, n: number): number {
  if (n === 1) return a[0];
  if (n === 2) return (a[0] + a[1]) / 2;
  const x = a[0];
  const y = a[1];
  const z = a[2];
  return Math.max(Math.min(x, y), Math.min(Math.max(x, y), z));
}
