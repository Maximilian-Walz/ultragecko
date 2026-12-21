// Skipping on the sing screen (sing/skip.ts): intro, break and outro offers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OUTRO_DELAY_MS, outroStartMs, SKIP_LEAD_MS, SKIP_MIN_MS, skipOffer } from "../src/sing/skip.ts";

// Notes 20–30 s and 45–60 s; the song ends at 90 s.
const spans: [number, number][] = [
  [20_000, 30_000],
  [45_000, 60_000],
];
const offer = (t: number, end = 90_000, last = 60_000) => skipOffer(t, spans, 20_000, last, end);

test("intro and break: offered while the next note is more than 10 s away, landing 3 s before it", () => {
  assert.deepEqual(offer(0), { kind: "intro", toMs: 20_000 - SKIP_LEAD_MS });
  assert.deepEqual(offer(9_999), { kind: "intro", toMs: 17_000 });
  assert.equal(offer(10_000), null); // exactly 10 s away
  assert.equal(offer(25_000), null); // inside a note
  assert.deepEqual(offer(31_000), { kind: "break", toMs: 42_000 });
  assert.equal(offer(36_000), null);
});

test("outro: from 2.5 s after the last note while more than 10 s are left", () => {
  assert.equal(outroStartMs(60_000, 90_000), 60_000 + OUTRO_DELAY_MS);
  assert.equal(offer(60_000 + OUTRO_DELAY_MS - 1), null); // the last line's popup still plays
  assert.deepEqual(offer(60_000 + OUTRO_DELAY_MS), { kind: "outro" });
  assert.deepEqual(offer(79_999), { kind: "outro" });
  assert.equal(offer(90_000 - SKIP_MIN_MS), null); // 10 s left: let it play out
});

test("outro: none when the rest is short, the end unknown, or #END cuts the song", () => {
  // 12.5 s after the last note: exactly the delay plus 10 s, not more.
  assert.equal(outroStartMs(60_000, 60_000 + OUTRO_DELAY_MS + SKIP_MIN_MS), null);
  assert.equal(outroStartMs(60_000, 60_000 + OUTRO_DELAY_MS + SKIP_MIN_MS + 1), 62_500);
  // Audio still decoding and no #END: the end is not known yet.
  assert.equal(outroStartMs(60_000, Infinity), null);
  assert.equal(offer(70_000, Infinity), null);
  // #END before the last note.
  assert.equal(outroStartMs(60_000, 55_000), null);
});

test("outro: waits for the last note of every voice (a duet's other voice may end later)", () => {
  // The voices in use end at 60 s, another voice sings until 75 s.
  assert.equal(offer(70_000, 120_000, 75_000), null);
  assert.deepEqual(offer(77_500, 120_000, 75_000), { kind: "outro" });
});

test("no notes: nothing to skip", () => {
  assert.equal(skipOffer(5_000, [], 0, 0, 90_000), null);
});
