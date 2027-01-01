import assert from "node:assert/strict";
import { test } from "node:test";
import { reasons } from "../src/library-problems.ts";

const song = { playable: true, needs_conversion: false, duplicate: false, missing_media: [], diagnostics: [], cut_short_ms: null as number | null };
const fault = (kind: string, severity: "warning" | "error", line: number | null, message = kind) => ({ kind, severity, line, message });

test("why a song cannot be sung", () => {
  assert.match(reasons({ ...song, playable: false, needs_conversion: true })[0], /MP2/);
  assert.deepEqual(reasons({ ...song, playable: false, missing_media: [{ kind: "audio", declared: "a.mp3", reason: "not_found" }] }), ["The audio file “a.mp3” is not in the song's folder."]);
  assert.match(reasons({ ...song, missing_media: [{ kind: "cover", declared: "../c.jpg", reason: "outside_folder" }] })[0], /outside the song's folder/);
  assert.equal(reasons({ ...song, playable: false }).length, 1, "there is always a reason");
});

test("music that ends before the notes", () => {
  assert.match(reasons({ ...song, cut_short_ms: 18_700 })[0], /ends 19 seconds before the last note/);
});

test("old notations the game understands are no fault", () => {
  const old = fault("deprecated", "warning", 3);
  assert.deepEqual(reasons({ ...song, diagnostics: [old] }), ["Nothing is wrong with this file."]);
  assert.deepEqual(reasons({ ...song, diagnostics: [old, fault("zero", "warning", 4)] }), ["Line 4: zero"]);
  assert.equal(reasons({ ...song, diagnostics: [fault("deprecated", "error", 3)] })[0], "Line 3: deprecated");
});

test("the same fault many times is one line; errors come first", () => {
  const diagnostics = [fault("zero", "warning", 4, "a note without length"), fault("zero", "warning", 9), fault("zero", "warning", 12), fault("end", "error", null, "no end")];
  assert.deepEqual(reasons({ ...song, diagnostics }), ["no end", "Line 4: a note without length (and 2 more like this)"]);
  const many = Array.from({ length: 8 }, (_, i) => fault(`k${i}`, "warning", i + 1));
  assert.equal(reasons({ ...song, diagnostics: many }).length, 7);
  assert.equal(reasons({ ...song, diagnostics: many }).at(-1), "And 2 other kinds of fault.");
});
