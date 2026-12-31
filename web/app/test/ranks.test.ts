// The encouraging lines under the end titles (theme/ranks.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { END_TITLES, subline, SUBLINES } from "../src/theme/ranks.ts";

test("sublines: every title has one, and no two titles share a line", () => {
  const owner = new Map<string, number>();
  for (let rank = 0; rank <= END_TITLES.length; rank++) {
    const lines = SUBLINES[rank];
    assert.ok(lines?.length, `rank ${rank} has a line`);
    for (const line of lines) {
      assert.equal(owner.get(line), undefined, `"${line}" belongs to ranks ${owner.get(line)} and ${rank}`);
      owner.set(line, rank);
    }
  }
});

test("subline: one of the rank's own lines, the same every time for a result", () => {
  for (let rank = 0; rank <= END_TITLES.length; rank++) {
    for (let i = 0; i < 50; i++) {
      const line = subline(rank, `song|Player|${i}|0`);
      assert.ok(line !== null && SUBLINES[rank].includes(line));
      assert.equal(subline(rank, `song|Player|${i}|0`), line);
    }
  }
});
