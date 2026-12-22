import assert from "node:assert/strict";
import { test } from "node:test";
import { artistOf, shownTitle, songLine, tagTexts, type Tagged } from "../src/queue.ts";

const song = (over: Partial<Tagged> = {}): Tagged => ({
  title: "Slow Blink [DUET]",
  display_title: "Slow Blink",
  artist: "Kip Vale",
  tags: [
    { kind: "duet", text: "Duet" },
    { kind: "version", text: "Live" },
  ],
  ...over,
});

test("the corner label is one plain line: title – artist · tags", () => {
  assert.equal(songLine(song()), "Slow Blink – Kip Vale · Duet · Live");
  assert.equal(songLine(song({ tags: [] })), "Slow Blink – Kip Vale");
  assert.equal(songLine(song({ artist: "" })), "Slow Blink · Duet · Live");
  assert.equal(
    songLine(song({ tags: [{ kind: "language", text: "Spanish" }, { kind: "length", text: "3:12" }] })),
    "Slow Blink – Kip Vale · Spanish · 3:12",
  );
});

test("featured artists from the title join the artist line", () => {
  const s = song({ title: "Glow (feat. Ash)", display_title: "Glow", display_artist: "Kip Vale feat. Ash", tags: [] });
  assert.equal(songLine(s), "Glow – Kip Vale feat. Ash");
  assert.equal(artistOf(s), "Kip Vale feat. Ash");
  assert.equal(artistOf(song({ artist: "" })), "Unknown artist");
  assert.equal(
    songLine(song({ tags: [{ kind: "from", text: "Known from Ice Palace" }] })),
    "Slow Blink – Kip Vale · Known from Ice Palace",
  );
});

test("older servers and queue entries without tags show the plain title", () => {
  const old: Tagged = { title: "Paper Moon (Live)", artist: "Kip Vale" };
  assert.equal(shownTitle(old), "Paper Moon (Live)");
  assert.equal(songLine(old), "Paper Moon (Live) – Kip Vale");
  assert.deepEqual(tagTexts(old), []);
});

test("tag texts keep their order and can leave out kinds", () => {
  assert.deepEqual(tagTexts(song()), ["Duet", "Live"]);
  assert.deepEqual(tagTexts(song(), ["duet"]), ["Live"]);
});
