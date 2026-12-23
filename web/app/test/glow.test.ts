// The glow sprite cache (theme/glow.ts): lookups by value, oldest entries dropped first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KeyCache } from "../src/theme/glow.ts";

test("finds an entry by all of its key parts, nothing for any other key", () => {
  const c = new KeyCache<string>(8);
  c.put("a", "#fff", 120, 2, 0.85, "core", "#fff");
  assert.equal(c.find("#fff", 120, 2, 0.85, "core", "#fff"), "a");
  assert.equal(c.find("#fff", 120, 2, 0.85, "core", "#000"), undefined);
  assert.equal(c.find("#fff", 121, 2, 0.85, "core", "#fff"), undefined);
  // Shorter keys fill the rest with 0; booleans and numbers stay apart.
  c.put("b", "#fff", 30, 2, true);
  assert.equal(c.find("#fff", 30, 2, true), "b");
  assert.equal(c.find("#fff", 30, 2, false), undefined);
  assert.equal(c.find("#fff", 30, 2, 1), undefined);
});

test("over its size, drops the oldest entries first; clear empties it", () => {
  const c = new KeyCache<number>(3);
  for (let i = 0; i < 5; i++) c.put(i, "x", i);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => c.find("x", i)), [undefined, undefined, 2, 3, 4]);
  // A dropped key can be added again, and counts as the newest.
  c.put(0, "x", 0);
  assert.deepEqual([0, 2, 3, 4].map((i) => c.find("x", i)), [0, undefined, 3, 4]);
  c.clear();
  assert.equal(c.find("x", 4), undefined);
  c.put(9, "x", 4);
  assert.equal(c.find("x", 4), 9);
});
