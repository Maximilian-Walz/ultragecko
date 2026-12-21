// The quick start's pure helpers (playback/head.ts): head sizing, frame-exact times, the prefix check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { exactFrame, exactNearestFrame, firstDifference, HEAD_AHEAD_MS, HEAD_MIN_BYTES, headBytes, id3v2Size, type PcmLike } from "../src/playback/head.ts";

test("headBytes: about HEAD_AHEAD_MS of the file beyond the start, at least HEAD_MIN_BYTES", () => {
  const mib = 1048576;
  // 8 MiB for 4 minutes: 20 s of it.
  assert.equal(headBytes(8 * mib, 0, 240_000), Math.ceil((8 * mib * HEAD_AHEAD_MS) / 240_000));
  // A later start needs more.
  assert.ok(headBytes(8 * mib, 30_000, 240_000) > headBytes(8 * mib, 0, 240_000));
  // Never less than the minimum.
  assert.equal(headBytes(100 * mib, 0, 3_600_000), Math.max(HEAD_MIN_BYTES, Math.ceil((100 * mib * HEAD_AHEAD_MS) / 3_600_000)));
  assert.equal(headBytes(1 * mib, 0, 3_600_000), HEAD_MIN_BYTES);
});

test("headBytes: short songs, unknown sizes and lengths decode whole (0)", () => {
  assert.equal(headBytes(NaN, 0, 240_000), 0);
  assert.equal(headBytes(0, 0, 240_000), 0);
  // 30 s song: the head would be most of it.
  assert.equal(headBytes(1_000_000, 0, 30_000), 0);
  // No length known: the head would be the whole file.
  assert.equal(headBytes(5_000_000, 0, 0), 0);
  // A start near the end.
  assert.equal(headBytes(5_000_000, 200_000, 220_000), 0);
});

test("exactFrame: frames whose time converts back exactly, at or after the time", () => {
  for (const sr of [44_100, 48_000, 96_000, 22_050]) {
    for (let i = 0; i < 20_000; i++) {
      const t = Math.random() * 20_000;
      const k = exactFrame(t, sr);
      assert.equal((k / sr) * sr, k, `round trip ${k} @ ${sr}`);
      assert.ok(k >= t * sr - 1e-6, "not before t");
      assert.ok(k - t * sr < 64, `close to t (${k - t * sr})`);
    }
    // Exactly on an exact frame stays there.
    for (let k = 48_000; k < 48_100; k++) if ((k / sr) * sr === k) assert.equal(exactFrame(k / sr, sr), k);
  }
});

test("exactNearestFrame rounds to the nearest exact frame", () => {
  assert.equal(exactNearestFrame(1.00001 / 48_000, 48_000), 1);
  assert.equal(exactNearestFrame(0, 48_000), 0);
  const k = exactNearestFrame(12.3456, 44_100);
  assert.ok(Math.abs(k - 12.3456 * 44_100) < 64);
  assert.equal((k / 44_100) * 44_100, k);
});

function pcm(channels: number[][], sampleRate = 48_000): PcmLike {
  const data = channels.map((c) => Float32Array.from(c));
  return { numberOfChannels: data.length, sampleRate, length: data[0].length, getChannelData: (c) => data[c] };
}

test("firstDifference: bit-exact prefix comparison over all channels", () => {
  const full = pcm([
    [0.1, 0.2, 0.3, 0.4, 0.5],
    [1, 2, 3, 4, 5],
  ]);
  assert.equal(firstDifference(pcm([[0.1, 0.2, 0.3], [1, 2, 3]]), full, 3), -1);
  assert.equal(firstDifference(pcm([[0.1, 0.2, 0.3], [1, 2, 9]]), full, 3), 2);
  assert.equal(firstDifference(pcm([[0.1, 0.25, 0.3], [1, 2, 9]]), full, 3), 1);
  // A difference after the compared range does not count.
  assert.equal(firstDifference(pcm([[0.1, 0.2, 0.7], [1, 2, 3]]), full, 2), -1);
  // -0 and 0 are not the same sample; channel count and rate must agree.
  assert.equal(firstDifference(pcm([[-0], [1]]), pcm([[0], [1]]), 1), 0);
  assert.equal(firstDifference(pcm([[0.1, 0.2, 0.3]]), full, 3), 0);
  assert.equal(firstDifference(pcm([[0.1], [1]], 44_100), pcm([[0.1], [1]]), 1), 0);
  // A head shorter than the range asked for.
  assert.equal(firstDifference(pcm([[0.1], [1]]), full, 3), 1);
});

test("id3v2Size: tag length from the syncsafe header, with footer; 0 without a tag", () => {
  const tag = (size: number[], flags = 0) => Uint8Array.from([0x49, 0x44, 0x33, 4, 0, flags, ...size, 0xff, 0xfb]);
  assert.equal(id3v2Size(tag([0, 0, 0x02, 0x01])), 10 + 257);
  assert.equal(id3v2Size(tag([0x01, 0x00, 0x00, 0x00])), 10 + (1 << 21));
  assert.equal(id3v2Size(tag([0, 0, 0, 5], 0x10)), 25);
  assert.equal(id3v2Size(tag([0, 0, 0x80, 0])), 0, "not syncsafe");
  assert.equal(id3v2Size(Uint8Array.from([0xff, 0xfb, 0x90, 0, 0, 0, 0, 0, 0, 0])), 0);
  assert.equal(id3v2Size(Uint8Array.from([0x49, 0x44, 0x33])), 0, "too short");
});
