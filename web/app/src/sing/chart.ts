/**
 * Play-ready view of a song chart: per voice, the lines with millisecond times, the time
 * at which the display switches to the next line, and the pitch mapping of each line's
 * notes into a lane (octave folding).
 */
import type { Chart, ChartNote, NoteKind } from "../api";

/** Semitones a lane shows top to bottom. Notes of one line keep their real intervals. */
export const LANE_SEMITONES = 15;
/** A gap before a line longer than this shows a countdown. */
export const LONG_GAP_MS = 4000;

export interface Note {
  kind: NoteKind;
  startMs: number;
  endMs: number;
  /** UltraStar pitch (0 = C4). */
  pitch: number;
  /** Pitch shifted by whole octaves into the line's lane window. */
  lanePitch: number;
  /** Syllable as shown in the lyrics ("~" continuation syllables are blank). */
  text: string;
  golden: boolean;
}

/**
 * A stretch of a line whose notes are all scored or all freestyle (not graded): consecutive
 * notes of the same kind merged, from the first one's start to the last one's end.
 */
export interface Stretch {
  startMs: number;
  endMs: number;
  free: boolean;
}

export interface Line {
  index: number;
  /** Index of the line in the voice's chart (with empty lines): `LineResult.line`. */
  chartIndex: number;
  startMs: number;
  endMs: number;
  /** From this time on the display shows the *next* line. */
  switchMs: number;
  notes: Note[];
  /** Lane window: lanePitch values lie in [low, low + LANE_SEMITONES]. */
  low: number;
  /** Silence (ms) between the previous line's end (or the song start) and this line. */
  gapBeforeMs: number;
  /** Scored and freestyle stretches in time order (one scored stretch: no freestyle). */
  stretches: Stretch[];
  /** The line has freestyle notes. */
  hasFree: boolean;
}

export interface Track {
  voice: number;
  name: string | null;
  lines: Line[];
}

export interface SongTimeline {
  tracks: Track[];
  /** Playback starts here (#START, else 0). */
  startMs: number;
  /** Playback ends here (#END, else the audio's end; set once audio is decoded). */
  endMs: number | null;
  firstNoteMs: number;
  lastNoteMs: number;
}

const isGolden = (k: NoteKind) => k === "golden" || k === "rap_golden";

/** Freestyle: shown, never graded (UltraStar "F" notes). */
export const isFree = (n: { kind: NoteKind }) => n.kind === "freestyle";

/** Splits a line's notes (time order) into scored and freestyle stretches. */
export function stretchesOf(notes: { kind: NoteKind; startMs: number; endMs: number }[]): Stretch[] {
  const out: Stretch[] = [];
  for (const n of notes) {
    const free = isFree(n);
    const last = out[out.length - 1];
    if (last && last.free === free) last.endMs = Math.max(last.endMs, n.endMs);
    else out.push({ startMs: n.startMs, endMs: n.endMs, free });
  }
  return out;
}

function displayText(n: ChartNote): string {
  // "~" marks a held continuation of the previous syllable: sung, but nothing new to read.
  return n.text.replace(/~/g, "");
}

/** Folds the line's pitches into a LANE_SEMITONES window around their median. */
function foldLine(pitches: number[]): { lanePitches: number[]; low: number } {
  const sorted = [...pitches].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  if (max - min <= LANE_SEMITONES) {
    const low = Math.floor((min + max - LANE_SEMITONES) / 2);
    return { lanePitches: pitches, low };
  }
  const median = sorted[Math.floor(sorted.length / 2)];
  const low = median - Math.floor(LANE_SEMITONES / 2);
  const lanePitches = pitches.map((p) => {
    let q = p;
    while (q < low) q += 12;
    while (q > low + LANE_SEMITONES) q -= 12;
    return q;
  });
  return { lanePitches, low };
}

export function buildTimeline(chart: Chart): SongTimeline {
  const tracks: Track[] = chart.voices.map((v) => {
    const lines: Line[] = [];
    for (const [chartIndex, l] of v.lines.entries()) {
      const notes = l.notes.filter((n) => n.start_ms !== null && n.end_ms !== null);
      if (notes.length === 0) continue;
      const { lanePitches, low } = foldLine(notes.map((n) => n.pitch));
      lines.push({
        index: lines.length,
        chartIndex,
        startMs: notes[0].start_ms!,
        endMs: Math.max(...notes.map((n) => n.end_ms!)),
        switchMs: 0,
        low,
        gapBeforeMs: 0,
        stretches: [],
        hasFree: false,
        notes: notes.map((n, i) => ({
          kind: n.kind,
          startMs: n.start_ms!,
          endMs: n.end_ms!,
          pitch: n.pitch,
          lanePitch: lanePitches[i],
          text: displayText(n),
          golden: isGolden(n.kind),
        })),
      });
      const made = lines[lines.length - 1];
      made.stretches = stretchesOf(made.notes);
      made.hasFree = made.stretches.some((x) => x.free);
      // Line breaks belong to the end of a line in the file; the next line is shown from there.
      lines[lines.length - 1].switchMs = l.break_ms ?? lines[lines.length - 1].endMs;
    }
    lines.forEach((line, i) => {
      const next = lines[i + 1];
      // A break placed after the next line's start (malformed files) must not hide that line.
      line.switchMs = next ? Math.min(Math.max(line.switchMs, line.endMs), next.startMs) : Infinity;
      line.gapBeforeMs = line.startMs - (i > 0 ? lines[i - 1].endMs : (chart.start_ms ?? 0));
    });
    return { voice: v.number, name: v.name, lines };
  });
  const all = tracks.flatMap((t) => t.lines);
  return {
    tracks,
    startMs: chart.start_ms ?? 0,
    endMs: chart.end_ms,
    firstNoteMs: all.length ? Math.min(...all.map((l) => l.startMs)) : 0,
    lastNoteMs: all.length ? Math.max(...all.map((l) => l.endMs)) : 0,
  };
}

/**
 * Finds the line shown at a time. Keeps a cursor so the per-frame lookup is O(1) during
 * normal playback and falls back to a binary search after seeks.
 */
export class LineCursor {
  private i = 0;
  constructor(private readonly lines: Line[]) {}

  /** Index of the line on display at `t` (-1 if the voice has no lines). */
  at(t: number): number {
    const lines = this.lines;
    if (lines.length === 0) return -1;
    let i = Math.min(this.i, lines.length - 1);
    if (i > 0 && t < lines[i - 1].switchMs) {
      let lo = 0;
      let hi = i;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (t < lines[mid].switchMs) hi = mid;
        else lo = mid + 1;
      }
      i = lo;
    }
    while (i < lines.length - 1 && t >= lines[i].switchMs) i++;
    this.i = i;
    return i;
  }
}
