// The lane gecko's streak pose (sing/streak.ts) and the results' last place (theme/ranks.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Note, Track } from "../src/sing/chart.ts";
import type { SungSegment } from "../src/sing/players.ts";
import { LanePose, NoteRun, POSE_HOLD_MS, RUN_NOTES } from "../src/sing/streak.ts";
import { endRank, lastPlace, resultPose } from "../src/theme/ranks.ts";

// Notes of 400 ms every 500 ms; note 3 is freestyle, note 5 golden.
const KINDS = ["normal", "normal", "normal", "freestyle", "normal", "golden", "normal", "normal", "normal", "normal"] as const;
const notes: Note[] = KINDS.map((kind, i) => ({ kind, startMs: i * 500, endMs: i * 500 + 400, pitch: 0, lanePitch: 0, text: "la", golden: kind === "golden" }));
const track = { voice: 1, name: null, lines: [{ notes: notes.slice(0, 5) }, { notes: notes.slice(5) }] } as unknown as Track;

/** Per-beat (100 ms) decided segments over a note: `hit` of its 4 beats are on pitch. */
function sung(i: number, hit: number): SungSegment[] {
  const n = notes[i];
  return [0, 1, 2, 3].map((b) => ({ startMs: n.startMs + b * 100, endMs: n.startMs + (b + 1) * 100, midi: 60, lanePitch: 0, hit: b < hit, golden: n.golden }));
}

test("run: counts scored notes hit (≥ 80 % of their beats) once decided; freestyle neither builds nor breaks it", () => {
  const r = new NoteRun(track);
  const segs: SungSegment[] = [];
  segs.push(...sung(0, 4), ...sung(1, 4));
  assert.equal(r.update(segs, 850), 1); // note 1 ends at 900: not decided yet
  assert.equal(r.update(segs, 900), 2);
  segs.push(...sung(2, 4));
  // Freestyle note 3 is not sung at all: no break.
  segs.push(...sung(4, 4));
  assert.equal(r.update(segs, 2400), 4); // notes 0, 1, 2, 4
  assert.equal(r.run, RUN_NOTES);
  // 3 of 4 beats (75 %) is a miss: the run starts over.
  segs.push(...sung(5, 3));
  assert.equal(r.update(segs, 2900), 0);
  segs.push(...sung(6, 4));
  assert.equal(r.update(segs, 3400), 1);
  // Not sung at all: a miss.
  assert.equal(r.update(segs, 3900), 0);
});

test("run: a note counts by its hit time (3 of 4 beats is not enough)", () => {
  const r = new NoteRun(track);
  const segs = sung(0, 4).filter((_, b) => b !== 2); // 3 of 4 beats, one missing in the middle
  assert.equal(r.update(segs, 400), 0);
  const r2 = new NoteRun(track);
  assert.equal(r2.update(sung(0, 4), 400), 1);
});

test("pose: streak while voiced on a run or a golden hit; held before going back; asleep at once", () => {
  const p = new LanePose();
  assert.equal(p.update(0, false, false, 9, false), "listening");
  assert.equal(p.update(10, false, true, RUN_NOTES - 1, false), "singing");
  assert.equal(p.update(20, false, true, RUN_NOTES, false), "streak");
  // The run breaks / the voice stops: streak stays for the hold, then back.
  assert.equal(p.update(20 + POSE_HOLD_MS - 1, false, true, 0, false), "streak");
  assert.equal(p.update(20 + POSE_HOLD_MS, false, true, 0, false), "singing");
  assert.equal(p.update(1000, false, true, 0, true), "streak"); // golden note hit
  assert.equal(p.update(1100, false, false, 0, false), "streak");
  assert.equal(p.update(1000 + POSE_HOLD_MS, false, false, 0, false), "listening");
  // A run without a voice is not a streak.
  assert.equal(p.update(2000, false, false, 10, false), "listening");
  p.update(3000, false, true, 10, false);
  assert.equal(p.update(3010, true, false, 10, false), "asleep");
  p.reset();
  assert.equal(p.pose, "listening");
});

test("last place: lowest total with 2+ scored players; ties share it; everyone tied or solo: nobody", () => {
  assert.deepEqual(lastPlace([9000, 4000]), [false, true]);
  assert.deepEqual(lastPlace([9000, 4000, 4000, 7000]), [false, true, true, false]);
  assert.deepEqual(lastPlace([5000, 5000, 5000]), [false, false, false]);
  assert.deepEqual(lastPlace([3000]), [false]);
  assert.deepEqual(lastPlace([]), []);
  // Players without a mic are not scored: never last, and do not count as a second player.
  assert.deepEqual(lastPlace([3000, null]), [false, false]);
  assert.deepEqual(lastPlace([null, 8000, 2000, null]), [false, false, true, false]);
  assert.deepEqual(lastPlace([0, 6000]), [true, false]);
});

test("results pose: last place is disappointed unless it is one of the top two titles", () => {
  // rank, hibernating, winner, last
  assert.equal(resultPose(endRank(4000), false, false, true), "disappointed");
  assert.equal(resultPose(endRank(8400), false, false, true), "disappointed"); // Ceiling walker
  assert.equal(resultPose(endRank(8510), false, false, true), "triumph"); // Neon legend
  assert.equal(resultPose(endRank(9500), false, false, true), "triumph"); // Ultragecko
  assert.equal(resultPose(0, true, false, true), "asleep");
  assert.equal(resultPose(endRank(9500), false, false, false), "triumph");
  assert.equal(resultPose(endRank(6000), false, true, false), "triumph");
  assert.equal(resultPose(endRank(6000), false, false, false), "idle");
});
