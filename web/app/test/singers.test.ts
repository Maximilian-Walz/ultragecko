// Who sings: known without asking (sing/singers.ts) and the lanes they get (sing/players.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Player } from "../src/mics/types.ts";
import { createPlayers, UNSCORED_SINGER } from "../src/sing/players.ts";
import { defaultSingers, knownSingers } from "../src/sing/singers.ts";

/** Keys ending in "!" are not connected; a digit at the start: always sings, in that place. */
const player = (key: string): Player => ({
  key,
  kind: "local",
  name: key.toUpperCase(),
  difficulty: "hard",
  cents: null,
  connected: !key.endsWith("!"),
  place: /^\d/.test(key) ? Number(key[0]) : null,
});
const mics = (players: string[]) => ({ players: () => players.map(player) });

test("known singers: who always sings, when nobody else could join; no player: the unscored lane", () => {
  assert.deepEqual(knownSingers(mics(["3b", "1a", "c!"]))!.map((s) => [s.slot, s.key]), [[1, "1a"], [3, "3b"]], "in their own places");
  assert.equal(knownSingers(mics(["1a", "b"])), null, "b is asked");
  assert.equal(knownSingers(mics(["0a", "1b", "2c", "3d", "4e", "5f", "6g", "7h", "8i", "j"]))!.length, 9, "no place left for j");
  assert.deepEqual(knownSingers(mics(["0a!"])), [UNSCORED_SINGER], "one who is away does not sing");
  assert.deepEqual(knownSingers(mics([])), [UNSCORED_SINGER]);
  assert.deepEqual(knownSingers(mics(["a!"])), [UNSCORED_SINGER], "nobody connected could join");
  assert.equal(knownSingers(mics(["a!", "b"])), null);
});

test("default singers: at most nine", () => {
  assert.deepEqual(defaultSingers(mics(["x!", ..."abcdefghij"])).map((s) => s.key), [..."abcdefghi"]);
});

test("lanes: a singer keeps the gecko of their place, voices alternate by lane", () => {
  const singers = [0, 2, 3].map((slot) => ({ slot, key: `m${slot}`, name: `S${slot}`, difficulty: "easy" as const }));
  const lanes = createPlayers(singers, 2);
  assert.deepEqual(lanes.map((p) => p.slot), [0, 2, 3]);
  assert.deepEqual(lanes.map((p) => p.track), [0, 1, 0]);
  assert.equal(new Set(lanes.map((p) => p.color)).size, 3);
  assert.deepEqual(createPlayers(singers, 2, [1, 1, 0]).map((p) => p.track), [1, 1, 0]);
});
