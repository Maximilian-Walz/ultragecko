// Who sings: known without asking (sing/singers.ts) and the lanes they get (sing/players.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Player } from "../src/mics/types.ts";
import { createPlayers, UNSCORED_SINGER } from "../src/sing/players.ts";
import { defaultSingers, knownSingers } from "../src/sing/singers.ts";

/** Keys ending in "!" are not connected. */
const player = (key: string): Player => ({ key, kind: "local", name: key.toUpperCase(), difficulty: "hard", connected: !key.endsWith("!") });
const mics = (players: string[], fixed: string[] = []) => ({ players: () => players.map(player), fixedSingers: () => fixed.map(player) });

test("known singers: the fixed ones in their order; nobody to ask: the unscored lane; else unknown", () => {
  assert.deepEqual(knownSingers(mics(["a", "b"], ["b", "a"]))!.map((s) => [s.slot, s.key]), [[0, "b"], [1, "a"]]);
  assert.deepEqual(knownSingers(mics([])), [UNSCORED_SINGER]);
  assert.deepEqual(knownSingers(mics(["a!"])), [UNSCORED_SINGER], "nobody connected could join");
  assert.equal(knownSingers(mics(["a!", "b"])), null);
  assert.deepEqual(knownSingers(mics(["a!"], ["a!"]))!.map((s) => s.key), ["a!"], "a fixed singer keeps the lane while offline");
});

test("default singers: at most four", () => {
  assert.deepEqual(defaultSingers(mics(["x!", "a", "b", "c", "d", "e"])).map((s) => s.key), ["a", "b", "c", "d"]);
});

test("lanes: a singer keeps the gecko of their place, voices alternate by lane", () => {
  const singers = [0, 2, 3].map((slot) => ({ slot, key: `m${slot}`, name: `S${slot}`, difficulty: "easy" as const }));
  const lanes = createPlayers(singers, 2);
  assert.deepEqual(lanes.map((p) => p.slot), [0, 2, 3]);
  assert.deepEqual(lanes.map((p) => p.track), [0, 1, 0]);
  assert.equal(new Set(lanes.map((p) => p.color)).size, 3);
  assert.deepEqual(createPlayers(singers, 2, [1, 1, 0]).map((p) => p.track), [1, 1, 0]);
});
