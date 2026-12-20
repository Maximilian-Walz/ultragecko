// The pitch worklet's stream timestamps (stream-clock.ts): back-to-back blocks keep the
// anchor, an input gap re-anchors so frames after it carry their real time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorStream } from "../src/stream-clock.ts";

const SR = 48_000;
const BLOCK = 128;

/** Feeds blocks at the given context times; returns the anchor used for each block. */
function feed(times: number[]): number[] {
  let start: number | null = null;
  let fed = 0;
  return times.map((t) => {
    start = anchorStream(start, fed, t, SR);
    fed += BLOCK;
    return start;
  });
}

/** Context times of `n` back-to-back blocks from `t0`, as an AudioWorklet's currentTime gives them. */
const blocks = (t0Frames: number, n: number) => Array.from({ length: n }, (_, i) => (t0Frames + i * BLOCK) / SR);

test("the first block anchors the stream at its own time", () => {
  assert.deepEqual(feed([1.5]), [1.5]);
});

test("back-to-back blocks keep the anchor (sample n at start + n / sampleRate)", () => {
  const anchors = feed(blocks(4800, 1000));
  assert.ok(anchors.every((a) => a === anchors[0]));
  assert.equal(anchors[0], 0.1);
});

test("an input gap re-anchors: the block after it lands at its real time", () => {
  // 10 blocks, then the input is inactive for 0.5 s (no process() calls with data), then 10 more.
  const before = blocks(0, 10);
  const after = blocks(10 * BLOCK + 0.5 * SR, 10);
  const anchors = feed([...before, ...after]);
  assert.equal(anchors[9], 0);
  // Sample 10 * BLOCK (the first after the gap) is at the gap's end, not 0.5 s earlier.
  assert.ok(Math.abs(anchors[10] + (10 * BLOCK) / SR - after[0]) < 1e-12);
  assert.ok(Math.abs(anchors[10] - 0.5) < 1e-12);
  // ... and the anchor holds again afterwards.
  assert.ok(anchors.slice(10).every((a) => a === anchors[10]));
});

test("rounding noise below one sample does not re-anchor", () => {
  let start: number | null = null;
  start = anchorStream(start, 0, 1.0, SR);
  const next = anchorStream(start, BLOCK, 1.0 + BLOCK / SR + 0.4 / SR, SR);
  assert.equal(next, start);
});

test("a block arriving early (the counted time is ahead) re-anchors too", () => {
  const anchors = feed([1.0, 1.0 + BLOCK / SR, 1.0 + BLOCK / SR]);
  assert.equal(anchors[1], 1.0);
  assert.ok(Math.abs(anchors[2] - (1.0 - BLOCK / SR)) < 1e-12);
});
