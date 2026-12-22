// The song loudness gain (Even out song volume): target, peak limit on boosts, caps,
// songs without a measurement, the setting off.
import assert from "node:assert/strict";
import { test } from "node:test";

import { dbToGain, MAX_GAIN_DB, MIN_GAIN_DB, PEAK_CEILING_DB, songGain, songGainDb, TARGET_LUFS } from "../src/playback/loudness.ts";

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("loud songs are turned down to the target, whatever their peak", () => {
  near(songGainDb({ loudness_lufs: TARGET_LUFS + 6, peak_db: 1.5 }, true), -6);
  near(songGainDb({ loudness_lufs: TARGET_LUFS, peak_db: 0 }, true), 0);
});

test("quiet songs are boosted up to the target, but never above the peak ceiling", () => {
  near(songGainDb({ loudness_lufs: TARGET_LUFS - 4, peak_db: -10 }, true), 4);
  // The peak allows only 2 dB of the 4 needed.
  near(songGainDb({ loudness_lufs: TARGET_LUFS - 4, peak_db: PEAK_CEILING_DB - 2 }, true), 2);
  // Peaks already above the ceiling: no boost, but no cut either (it is quiet).
  near(songGainDb({ loudness_lufs: TARGET_LUFS - 4, peak_db: 0.5 }, true), 0);
});

test("the gain stays within its range", () => {
  near(songGainDb({ loudness_lufs: TARGET_LUFS + 30, peak_db: 6 }, true), MIN_GAIN_DB);
  near(songGainDb({ loudness_lufs: TARGET_LUFS - 30, peak_db: -40 }, true), MAX_GAIN_DB);
});

test("no measurement or the setting off: unchanged", () => {
  for (const s of [{}, { loudness_lufs: null, peak_db: null }, { loudness_lufs: -20, peak_db: null }, { loudness_lufs: NaN, peak_db: -3 }]) {
    near(songGainDb(s, true), 0);
    near(songGain(s, true), 1);
  }
  near(songGain({ loudness_lufs: TARGET_LUFS + 6, peak_db: 0 }, false), 1);
});

test("linear factor", () => {
  near(dbToGain(0), 1);
  near(songGain({ loudness_lufs: TARGET_LUFS + 20, peak_db: 0 }, true), dbToGain(MIN_GAIN_DB));
  assert.ok(Math.abs(dbToGain(-6) - 0.501187) < 1e-6);
});
