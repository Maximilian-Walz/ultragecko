// A phone's connection on the microphone screen (mics/phones.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { LinkMeter } from "../src/mics/phones.ts";

/** Ten seconds of messages every 20 ms with the delays `delay(i)`; what the meter says then. */
function measure(delay: (i: number) => number) {
  const m = new LinkMeter();
  for (let i = 0; i < 500; i++) m.add(delay(i), i * 20);
  return m.link(10_000);
}

test("the connection is judged by its slowest messages, not by the usual ones", () => {
  assert.equal(new LinkMeter().link(0), null);
  assert.deepEqual(measure(() => 40), { delayMs: 40, worstMs: 40, quality: "good" });
  assert.equal(measure((i) => (i % 25 === 0 ? 220 : 40))?.quality, "fair");
  assert.deepEqual(measure((i) => (i % 25 === 0 ? 400 : 40)), { delayMs: 40, worstMs: 400, quality: "poor" });
  // Only the last seconds count.
  assert.equal(measure((i) => (i < 240 ? 400 : 40))?.quality, "good");
});

test("a phone that stopped sending has no connection to show", () => {
  const m = new LinkMeter();
  for (let i = 0; i < 100; i++) m.add(40, i * 20);
  assert.equal(m.link(20_000), null);
});
