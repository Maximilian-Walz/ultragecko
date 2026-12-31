// The gecko a name gets: always the same one, varied between names, its pattern visible.
import assert from "node:assert/strict";
import { test } from "node:test";
import { avatarFromName, COLORS, contrast, MIN_CONTRAST, parseAvatar, PATTERN_COLORS, PATTERNS, randomAvatar } from "../src/gecko/avatar.ts";

const NAMES = Array.from({ length: 2000 }, (_, i) => `Player ${i}`);

test("the same name gives the same gecko, whatever its case and the spaces around it", () => {
  for (const name of ["Mira", "Jürgen", "Player 1", "李雷", ""]) {
    assert.deepEqual(avatarFromName(name), avatarFromName(name));
    assert.deepEqual(avatarFromName(`  ${name.toUpperCase()} `), avatarFromName(name.toLowerCase()));
  }
  assert.deepEqual(avatarFromName("Ju\u0308rgen"), avatarFromName("J\u00fcrgen"), "composed or not");
});

test("a name keeps its gecko from release to release", () => {
  assert.deepEqual(avatarFromName("Mira"), { color: "orange", pattern: "bands", patternColor: "#3a1806", crest: false });
});

test("names spread over every choice", () => {
  const all = NAMES.map(avatarFromName);
  const share = (hit: (a: (typeof all)[number]) => boolean) => all.filter(hit).length / all.length;
  for (const c of COLORS) assert.ok(share((a) => a.color === c) > 0.5 / COLORS.length, c);
  for (const p of PATTERNS) assert.ok(share((a) => a.pattern === p) > 0.5 / PATTERNS.length, p);
  for (const p of PATTERN_COLORS) assert.ok(share((a) => a.patternColor === p.hex) > 0.01, p.name);
  const crests = share((a) => a.crest);
  assert.ok(crests > 0.25 && crests < 0.42, `${crests}`);
});

test("the pattern shows on the skin, for names and at random", () => {
  for (const a of [...NAMES.map(avatarFromName), ...NAMES.map(randomAvatar)]) assert.ok(contrast(a.color, a.patternColor) >= MIN_CONTRAST, JSON.stringify(a));
  assert.ok(contrast("orange", "#ff6a14") < 0.1, "orange on orange does not");
  for (const c of COLORS) assert.ok(PATTERN_COLORS.filter((p) => contrast(c, p.hex) >= MIN_CONTRAST).length >= 5, c);
});

test("a gecko read back is the same; anything else is none", () => {
  for (const a of NAMES.map(avatarFromName)) assert.deepEqual(parseAvatar(JSON.parse(JSON.stringify(a))), a);
  const ok = avatarFromName("Mira");
  for (const bad of [null, undefined, 3, "blue", {}, { ...ok, color: "mud" }, { ...ok, pattern: 1 }, { ...ok, patternColor: "red" }]) assert.equal(parseAvatar(bad), null);
  assert.equal(parseAvatar({ ...ok, crest: "yes" })!.crest, false);
});
