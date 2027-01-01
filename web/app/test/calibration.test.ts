// Latency calibration maths (mics/calibration.ts estimate) on synthetic mic frames.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BURSTS } from "../src/mics/calibration-schedule.ts";
import { estimate, MAX_SPREAD_MS, MIN_HEARD, type TimedFrame } from "../src/mics/calibration.ts";

/** Frames every 10 ms; each burst heard `delay(i)` ms late at its pitch (null: not heard). */
function frames(delay: (i: number) => number | null, octave = 0, ringMs = 0): TimedFrame[] {
  const out: TimedFrame[] = [];
  const end = BURSTS[BURSTS.length - 1].startMs + 2000;
  for (let t = 0; t < end; t += 10) {
    let midi: number | null = null;
    BURSTS.forEach((b, i) => {
      const d = delay(i);
      if (d !== null && t >= b.startMs + d && t < b.startMs + d + b.durMs + ringMs) midi = b.midi + 12 * octave;
    });
    out.push({ songMs: t, midi });
  }
  return out;
}

test("a constant delay is found exactly", () => {
  const r = estimate("mic", frames(() => 120));
  assert.equal(r.ok, true, r.reason ?? "");
  assert.equal(r.heard, BURSTS.length);
  assert.ok(Math.abs(r.offsetMs - 120) <= 10, `offset ${r.offsetMs}`);
  assert.ok(r.spreadMs <= MAX_SPREAD_MS);
});

test("an octave off still counts (pitch class)", () => {
  const r = estimate("mic", frames(() => 60, -1));
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.offsetMs - 60) <= 10);
});

test("nothing heard: not ok, with a reason", () => {
  const r = estimate("mic", frames(() => null));
  assert.equal(r.ok, false);
  assert.equal(r.heard, 0);
  assert.ok(Number.isNaN(r.offsetMs));
  assert.match(r.reason!, /No test tone/);
});

test("too few tones heard: not ok", () => {
  const r = estimate("mic", frames((i) => (i < MIN_HEARD - 1 ? 80 : null)));
  assert.equal(r.ok, false);
  assert.equal(r.heard, MIN_HEARD - 1);
  assert.match(r.reason!, /Heard only/);
});

test("inconsistent delays: not ok (spread)", () => {
  const r = estimate("mic", frames((i) => (i % 2 ? 40 : 260)));
  assert.equal(r.ok, false);
  assert.match(r.reason!, /inconsistently/);
});

test("one outlier does not move the median", () => {
  const r = estimate("mic", frames((i) => (i === 3 ? 500 : 100)));
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.offsetMs - 100) <= 10);
});

test("a tone ringing on in an echoing room is timed by its start", () => {
  const r = estimate("mic", frames(() => 120, 0, 400));
  assert.equal(r.ok, true, r.reason ?? "");
  assert.equal(r.heard, BURSTS.length);
  assert.ok(Math.abs(r.offsetMs - 120) <= 10, `offset ${r.offsetMs}`);
});

test("short blips at a tone's pitch before it are not the tone", () => {
  const f = frames(() => 120);
  for (const b of BURSTS) for (const x of f) if (x.songMs >= b.startMs - 20 && x.songMs < b.startMs + 10) x.midi = b.midi;
  const r = estimate("mic", f);
  assert.ok(r.ok && Math.abs(r.offsetMs - 120) <= 10, `offset ${r.offsetMs}`);
});

test("missed tones: too quiet and too loud a room are told apart", () => {
  const level = (room: number, tone: number) =>
    frames(() => null).map((f) => ({ ...f, level: BURSTS.some((b) => f.songMs >= b.startMs && f.songMs < b.startMs + b.durMs) ? tone : room }));
  assert.match(estimate("mic", level(0.0005, 0.002)).reason!, /Too quiet/);
  assert.match(estimate("mic", level(0.05, 0.06)).reason!, /too loud/);
  assert.match(estimate("mic", []).reason!, /sent no sound/);
});

test("an unsteady phone is told about its Wi-Fi", () => {
  assert.match(estimate("phone:x", frames((i) => (i % 2 ? 40 : 260))).reason!, /Wi-Fi/);
});
