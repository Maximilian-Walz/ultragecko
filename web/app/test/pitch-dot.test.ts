// The playhead's pitch dot (sing/pitch-dot.ts): reference note, octave folding, the
// tolerance mapping that keeps the dot in the tube exactly when the scorer counts the pitch,
// and the live pitch smoothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Line, Note, Track } from "../src/sing/chart.ts";
import {
  dotLanePitch,
  EDGE_MARGIN,
  FADE_OUT_MS,
  foldShift,
  LivePitch,
  nearestOctave,
  referenceNote,
  refLanePitch,
  TOLERANCE,
  toleranceOf,
  toleranceOffset,
  trueLanePitch,
  TUBE_HALF,
  OUT_OF_TUBE,
  type DotPlace,
} from "../src/sing/pitch-dot.ts";

const note = (startMs: number, endMs: number, pitch: number, kind: Note["kind"] = "normal", lanePitch = pitch): Note => ({
  kind,
  startMs,
  endMs,
  pitch,
  lanePitch,
  text: "la",
  golden: kind === "golden",
});
const line = (notes: Note[], low: number): Line => ({
  index: 0,
  chartIndex: 0,
  startMs: notes[0].startMs,
  endMs: notes[notes.length - 1].endMs,
  switchMs: Infinity,
  notes,
  low,
  gapBeforeMs: 0,
});

// Line 1: 10–12 s (a freestyle and a rap note in it), line 2: 20–21 s.
const l1 = line([note(10_000, 10_500, 0), note(10_500, 11_000, 4, "freestyle"), note(11_000, 11_500, 7, "rap"), note(11_500, 12_000, 5, "golden")], -7);
const l2 = line([note(20_000, 20_400, 12, "normal", 0), note(20_500, 21_000, 9, "normal", -3)], -10);
const track: Track = { voice: 1, name: null, lines: [l1, l2] };

test("reference note: the pitched note under the playhead, else the next pitched note", () => {
  assert.equal(referenceNote(track, 0), l1.notes[0]); // intro: the first note
  assert.equal(referenceNote(track, 10_200), l1.notes[0]); // during it
  assert.equal(referenceNote(track, 10_600), l1.notes[3]); // freestyle: not scored, the next pitched one
  assert.equal(referenceNote(track, 11_200), l1.notes[3]); // rap: any pitch scores, the next pitched one
  assert.equal(referenceNote(track, 11_600), l1.notes[3]); // golden counts
  assert.equal(referenceNote(track, 15_000), l2.notes[0]); // break: the next line's first note
  assert.equal(referenceNote(track, 20_450), l2.notes[1]); // between notes: the next one
  assert.equal(referenceNote(track, 21_000), null); // after the last note
  assert.equal(referenceNote({ voice: 1, name: null, lines: [] }, 0), null);
});

test("a note of another line is placed in the displayed line's window", () => {
  assert.equal(refLanePitch(l1.notes[0], l1), 0);
  // l2's first note (pitch 12) while l1 (window -7..8) is still shown: folded to 0.
  assert.equal(refLanePitch(l2.notes[0], l1), 0);
  assert.equal(refLanePitch(l2.notes[0], l2), 0); // its own lane pitch
});

test("octave folding: nearest octave, with hysteresis at the tritone", () => {
  assert.equal(nearestOctave(48, 62), 60);
  assert.equal(nearestOctave(75, 62), 63);
  assert.equal(foldShift(48, 60, NaN), 12);
  assert.equal(foldShift(72.4, 60, NaN), -12);
  // 6.3 semitones above: the next octave down is nearer, but the octave in use is kept…
  assert.equal(foldShift(66.3, 60, NaN), -12);
  assert.equal(foldShift(66.3, 60, 0), 0);
  // …until the pitch is more than 6.5 semitones away.
  assert.equal(foldShift(66.6, 60, 0), -12);
});

test("tolerance mapping: accepted pitches inside the tube, rejected ones outside, the true distance further out", () => {
  for (const diff of ["easy", "medium", "hard"] as const) {
    const tol = TOLERANCE[diff];
    // Every pitch the scorer accepts (rounded within the tolerance) stays inside ±TUBE_HALF…
    for (let d = -(tol + 0.499); d <= tol + 0.499; d += 0.01) assert.ok(Math.abs(toleranceOffset(d, tol)) <= TUBE_HALF + 1e-9, `${diff} ${d}`);
    // …a rejected one has its centre off the tube (half height 0.6 semitone)…
    for (const d of [tol + 0.5, tol + 0.51, tol + 1, -(tol + 0.5), -(tol + 3)]) assert.ok(Math.abs(toleranceOffset(d, tol)) >= OUT_OF_TUBE, `${diff} out ${d}`);
    // …and from one semitone beyond the edge on, the true distance.
    assert.equal(toleranceOffset(tol + 1.5, tol), tol + 1.5);
    assert.equal(toleranceOffset(-(tol + 2.5), tol), -(tol + 2.5));
    // Monotonic, without other jumps than the one at the tolerance's edge.
    let prev = toleranceOffset(-6, tol);
    for (let d = -6 + 0.005; d <= 6; d += 0.005) {
      const v = toleranceOffset(d, tol);
      const edgeStep = Math.abs(Math.abs(d) - (tol + 0.5)) < 0.006;
      assert.ok(v >= prev && (edgeStep || v - prev < (tol + 1) * 0.0051), `${diff} ${d}`);
      prev = v;
    }
  }
  // Hard: the true distance from 1.5 semitones on.
  assert.equal(toleranceOffset(1.5, 0), 1.5);
  assert.equal(toleranceOffset(-3, 0), -3);
});

test("dot position: folded to the reference note, compressed by the tolerance, clamped to the lane", () => {
  const out: DotPlace = { lane: 0, edge: 0, shift: NaN };
  // Intro, pre-tuning to l1's first note (C4 = MIDI 60, lane pitch 0): humming E2 (MIDI 40,
  // 4 semitones above in pitch class) on Hard shows 4 semitones above the tube.
  dotLanePitch(40, l1.notes[0], l1, 0, NaN, out);
  assert.deepEqual([out.lane, out.edge, out.shift], [4, 0, 24]);
  // Medium: a semitone sharp is accepted, so it is drawn inside the tube.
  dotLanePitch(61, l1.notes[0], l1, 1, NaN, out);
  assert.equal(out.lane, 0 + TUBE_HALF * (1 / 1.5));
  assert.ok(out.lane < 0.6);
  // Hard: the same semitone is a miss, drawn outside the tube, about a semitone above.
  dotLanePitch(61, l1.notes[0], l1, 0, NaN, out);
  assert.ok(out.lane > 0.75 && out.lane < 1.2, String(out.lane));
  // The next line's note while this line shows (break): placed in this line's window.
  dotLanePitch(62, l2.notes[0], l1, 0, NaN, out);
  assert.equal(out.lane, 2);
  // l2 (window -10..5): its second note at lane -3 (pitch 9 = MIDI 69); singing 5.5 above
  // is lane 2.5, inside; a note low in the window and a pitch 5 below clamps to the bottom.
  dotLanePitch(74.5, l2.notes[1], l2, 0, NaN, out);
  assert.deepEqual([out.lane, out.edge], [2.5, 0]);
  const low = line([note(0, 100, 0, "normal", -9), note(100, 200, 15, "normal", 6)], -9);
  dotLanePitch(55, low.notes[0], low, 0, NaN, out);
  assert.deepEqual([out.lane, out.edge], [-9 - EDGE_MARGIN, -1]);
  dotLanePitch(75 + 5, low.notes[1], low, 0, NaN, out);
  assert.deepEqual([out.lane, out.edge], [6 + EDGE_MARGIN, 1]);
  // A rejected pitch next to a note at the window's edge stays off its tube (± 0.6).
  dotLanePitch(75 + 1, low.notes[1], low, 0, NaN, out);
  assert.ok(out.lane - 6 > 0.6, String(out.lane));
  // No note left: the pitch folded around the window's middle, no clamping needed.
  dotLanePitch(64, null, l1, 2, NaN, out);
  assert.equal(out.lane, 4);
});

test("live pitch: median removes single outliers, octave errors do not move it", () => {
  const p = new LivePitch(80);
  let now = 0;
  const feed = (midi: number | null, level = 0.1) => {
    now += 10;
    p.push(midi, level, now);
    p.update(now);
  };
  for (let i = 0; i < 20; i++) feed(60);
  assert.ok(Math.abs(p.value - 60) < 1e-6);
  assert.equal(p.alpha, 1);
  feed(72); // octave error: unwrapped to 60
  feed(60);
  assert.ok(Math.abs(p.value - 60) < 1e-6, `octave ${p.value}`);
  feed(67); // a single fifth error: the median keeps 60
  feed(60);
  assert.ok(Math.abs(p.value - 60) < 0.01, `fifth ${p.value}`);
  // A real move to 62 glides: τ 35 ms → about two thirds after one τ past the median.
  feed(62);
  feed(62); // median now 62
  const v0 = p.value;
  for (let i = 0; i < 4; i++) feed(62);
  assert.ok(v0 < 60.6 && p.value > 61.4 && p.value < 62, `glide ${v0} → ${p.value}`);
  for (let i = 0; i < 20; i++) feed(62);
  assert.ok(Math.abs(p.value - 62) < 0.01);
});

test("live pitch: shown while voiced, hidden quickly when silent or when frames stop", () => {
  const p = new LivePitch(80);
  let now = 1000;
  p.update(now);
  assert.equal(p.alpha, 0);
  for (let i = 0; i < 5; i++) {
    now += 10;
    p.push(57, 0.05, now);
    p.update(now);
  }
  assert.ok(p.voiced(now) && p.alpha === 1);
  // Two unvoiced frames (a dropout): still shown.
  for (let i = 0; i < 2; i++) {
    now += 10;
    p.push(null, 0.05, now);
    p.update(now);
  }
  assert.ok(p.voiced(now));
  // A quiet but pitched frame is silence too; four in a row hide it.
  for (let i = 0; i < 2; i++) {
    now += 10;
    p.push(57, 0.001, now);
    p.update(now);
  }
  assert.ok(!p.voiced(now));
  now += FADE_OUT_MS;
  p.update(now);
  assert.equal(p.alpha, 0);
  // Phone-like: batches every 50 ms keep it up; when they stop it goes after the hold.
  const q = new LivePitch(200);
  let t = 0;
  for (let b = 0; b < 6; b++) {
    t += 50;
    for (let k = 0; k < 5; k++) q.push(64 + k * 0.01, 0.05, t);
    for (let f = 0; f < 3; f++) q.update(t + f * 16);
    assert.ok(q.voiced(t + 40), `batch ${b}`);
  }
  assert.ok(q.voiced(t + 200) && !q.voiced(t + 201));
});

test("live pitch: a new tone after a pause starts where it is (no glide)", () => {
  const p = new LivePitch(80);
  let now = 0;
  for (let i = 0; i < 10; i++) p.push(60, 0.1, (now += 10));
  p.update(now);
  for (let i = 0; i < 30; i++) p.push(null, 0.0, (now += 10));
  p.push(65, 0.1, (now += 10));
  p.update(now);
  assert.equal(p.value, 65);
  p.reset();
  assert.ok(Number.isNaN(p.value) && p.alpha === 0);
});

test("smooth dot: the true pitch, the same whichever note comes next; only the octave follows the note", () => {
  const out: DotPlace = { lane: 0, edge: 0, shift: NaN };
  // Half a semitone sharp of C4, before and during notes of pitch 0 and 5: always lane 0.5.
  for (const ref of [l1.notes[0], l1.notes[3]]) {
    trueLanePitch(60.5, ref, l1, out.shift, out);
    assert.deepEqual([out.lane, out.edge], [0.5, 0]);
  }
  // An octave lower is the same place.
  trueLanePitch(48.5, l1.notes[0], l1, NaN, out);
  assert.equal(out.lane, 0.5);
  // A note shown in another octave than it is sung in: on its tube.
  trueLanePitch(72.2, l2.notes[0], l2, NaN, out);
  assert.ok(Math.abs(out.lane - 0.2) < 1e-9);
});

test("a limit in cents: the tube holds exactly the pitches within it", () => {
  for (const cents of [25, 75, 125, 250]) {
    const tol = toleranceOf({ difficulty: "easy", cents });
    assert.ok(Math.abs(toleranceOffset(cents / 100 - 0.001, tol)) <= TUBE_HALF, `${cents}`);
    assert.ok(Math.abs(toleranceOffset(cents / 100 + 0.001, tol)) >= OUT_OF_TUBE, `${cents}`);
  }
  assert.equal(toleranceOf({ difficulty: "easy", cents: null }), TOLERANCE.easy);
});
