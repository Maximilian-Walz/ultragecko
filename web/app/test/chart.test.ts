// The song timeline (sing/chart.ts buildTimeline): line times, switch times, gaps, octave folding.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Chart, ChartNote } from "../src/api.ts";
import { buildTimeline, FREE_LINE_SHARE, freeShare, LANE_SEMITONES } from "../src/sing/chart.ts";

const note = (start: number, end: number, pitch: number, text = "la", kind: ChartNote["kind"] = "normal"): ChartNote => ({
  kind,
  start_beat: 0,
  duration: 0,
  pitch,
  midi: pitch + 60,
  text,
  start_ms: start,
  end_ms: end,
});

function chart(lines: { notes: ChartNote[]; break_ms?: number | null }[][], start_ms: number | null = null): Chart {
  return {
    start_ms,
    end_ms: null,
    voices: lines.map((ls, i) => ({ number: i + 1, name: null, lines: ls.map((l) => ({ start_beat: 0, end_beat: 0, break_ms: l.break_ms ?? null, notes: l.notes })) })),
  } as unknown as Chart;
}

test("lines get times, switch at the break and gaps", () => {
  const t = buildTimeline(chart([[{ notes: [note(1000, 1500, 0), note(1500, 2000, 2)], break_ms: 2500 }, { notes: [note(3000, 3400, 4)] }]], 200));
  const [a, b] = t.tracks[0].lines;
  assert.equal(a.startMs, 1000);
  assert.equal(a.endMs, 2000);
  assert.equal(a.switchMs, 2500);
  assert.equal(a.gapBeforeMs, 800); // from #START
  assert.equal(b.switchMs, Infinity); // the last line stays
  assert.equal(b.gapBeforeMs, 1000);
  assert.equal(t.firstNoteMs, 1000);
  assert.equal(t.lastNoteMs, 3400);
  assert.equal(t.startMs, 200);
});

test("a break after the next line's start never hides that line", () => {
  const t = buildTimeline(chart([[{ notes: [note(0, 500, 0)], break_ms: 5000 }, { notes: [note(1000, 1500, 0)] }]]));
  assert.equal(t.tracks[0].lines[0].switchMs, 1000);
});

test("empty and untimed lines are skipped; chartIndex keeps the original index", () => {
  const untimed = { ...note(0, 0, 0), start_ms: null, end_ms: null };
  const t = buildTimeline(chart([[{ notes: [] }, { notes: [untimed] }, { notes: [note(100, 200, 0)] }]]));
  assert.equal(t.tracks[0].lines.length, 1);
  assert.equal(t.tracks[0].lines[0].chartIndex, 2);
  assert.equal(t.tracks[0].lines[0].index, 0);
});

test("wide lines fold by octaves into the lane; narrow ones keep their pitches", () => {
  const narrow = buildTimeline(chart([[{ notes: [note(0, 100, 0), note(100, 200, 7)] }]])).tracks[0].lines[0];
  assert.deepEqual(narrow.notes.map((n) => n.lanePitch), [0, 7]);
  const wide = buildTimeline(chart([[{ notes: [note(0, 100, 0), note(100, 200, 2), note(200, 300, 30)] }]])).tracks[0].lines[0];
  for (const n of wide.notes) {
    assert.ok(n.lanePitch >= wide.low && n.lanePitch <= wide.low + LANE_SEMITONES, `${n.lanePitch} in [${wide.low}, +${LANE_SEMITONES}]`);
    assert.equal((((n.lanePitch - n.pitch) % 12) + 12) % 12, 0);
  }
});

test("golden notes and ~ continuations", () => {
  const t = buildTimeline(chart([[{ notes: [note(0, 100, 0, "Hel", "golden"), note(100, 200, 0, "~")] }]]));
  const [a, b] = t.tracks[0].lines[0].notes;
  assert.equal(a.golden, true);
  assert.equal(b.text, "");
});

test("duets: one track per voice", () => {
  const t = buildTimeline(chart([[{ notes: [note(0, 100, 0)] }], [{ notes: [note(500, 600, 0)] }]]));
  assert.equal(t.tracks.length, 2);
  assert.equal(t.firstNoteMs, 0);
  assert.equal(t.lastNoteMs, 600);
});

test("freestyle lines: only lines (almost) all freestyle by note time", () => {
  const t = buildTimeline(
    chart([
      [
        // Mixed, mostly scored: golden and rap notes are scored.
        { notes: [note(1000, 1200, 0), note(1300, 1500, 1, "a", "freestyle"), note(1500, 1700, 2, "b", "freestyle"), note(1800, 2000, 0, "c", "golden"), note(2000, 2100, 0, "d", "rap")] },
        { notes: [note(3000, 3400, 4)] },
        { notes: [note(4000, 4400, 4, "x", "freestyle")] },
        // Rap style: many short freestyle notes, one scored: 85 % freestyle by time.
        { notes: [...Array.from({ length: 17 }, (_, k) => note(5000 + k * 100, 5100 + k * 100, 0, "f", "freestyle")), note(6700, 7000, 0)] },
        // Many freestyle notes but most of the time scored (long scored notes): a scored line.
        { notes: [...Array.from({ length: 10 }, (_, k) => note(8000 + k * 50, 8050 + k * 50, 0, "f", "freestyle")), note(8500, 9500, 0)] },
      ],
    ]),
  );
  const [mixed, scored, free, rap, longScored] = t.tracks[0].lines;
  assert.equal(freeShare(mixed.notes), 400 / 900);
  assert.deepEqual([mixed.hasFree, mixed.freeLine], [true, false]);
  assert.deepEqual([scored.hasFree, scored.freeLine], [false, false]);
  assert.deepEqual([free.hasFree, free.freeLine], [true, true]);
  assert.deepEqual([rap.hasFree, rap.freeLine], [true, true]);
  assert.deepEqual([longScored.hasFree, longScored.freeLine], [true, false]);
  assert.equal(FREE_LINE_SHARE, 0.8);
});
