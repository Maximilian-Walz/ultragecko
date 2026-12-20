// Loads the built package (run `pnpm run build` first) and scores synthetic
// performances of fixtures from testdata/songs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { before, test } from "node:test";

import {
  GameSong,
  initSync,
  PushOutcome,
  Scorer,
  SegmentField,
  type VoiceChart,
} from "../pkg/game.js";

const pkg = resolve(import.meta.dirname, "../pkg");
const fixtures = resolve(import.meta.dirname, "../../../testdata/songs");
const STRIDE = SegmentField.Stride;

before(() => {
  initSync({ module: readFileSync(resolve(pkg, "game_bg.wasm")) });
});

function load(name: string): GameSong {
  return GameSong.parse(readFileSync(resolve(fixtures, name)));
}

/** Frames every 10 ms as [t, midi, level] triples: the target pitch (a
 *  little sharp) inside scored notes, unvoiced elsewhere. */
function perfectFrames(voice: VoiceChart): Float64Array {
  const notes = voice.lines
    .flatMap((l) => l.notes)
    .filter((n) => n.kind !== "freestyle" && n.duration > 0);
  const first = Math.min(...notes.map((n) => n.start_ms!));
  const last = Math.max(...notes.map((n) => n.end_ms!));
  const out: number[] = [];
  for (let t = first - 200 + 5; t < last + 200; t += 10) {
    const n = notes.find((n) => n.start_ms! <= t && t < n.end_ms!);
    out.push(t, n ? n.midi + 0.2 : NaN, n ? 0.1 : 0.001);
  }
  return Float64Array.from(out);
}

function silentFrames(voice: VoiceChart): Float64Array {
  const f = perfectFrames(voice);
  for (let i = 1; i < f.length; i += 3) f[i] = NaN;
  return f;
}

test("parses a fixture", () => {
  const song = load("clean_modern.txt");
  assert.equal(song.playable, true);
  assert.equal(song.hasTiming, true);
  assert.deepEqual([...song.voiceNumbers], [1]);
  assert.deepEqual(song.diagnostics(), []);
  const info = song.info();
  assert.equal(info.title, "Paper Lanterns");
  assert.equal(info.ms_per_beat, 50);
  assert.equal(info.format_version, "1.2.0");
  const v = song.voice(1);
  assert.equal(v.lines.length, 3);
  assert.equal(v.lines[0]!.text, "Paper lanterns");
  assert.equal(v.lines[0]!.break_ms, 2700);
  assert.equal(song.beatToMs(14), 2700);
  assert.match(song.text, /^#VERSION:1\.2\.0/);
  assert.throws(() => song.voice(2), /no voice 2/);
  song.free();
});

test("perfect performance scores 10000", () => {
  for (const name of ["clean_modern.txt", "duet.txt", "crlf_decimal_comma.txt"]) {
    const song = load(name);
    for (const n of song.voiceNumbers) {
      const scorer = new Scorer(song, n);
      const frames = perfectFrames(song.voice(n));
      assert.equal(scorer.pushBatch(frames), frames.length / 3);
      const s = scorer.finish();
      assert.equal(s.score.total, 10000, `${name} P${n}: ${JSON.stringify(s)}`);
      assert.equal(scorer.total, 10000);
      assert.equal(s.perfect_lines, s.lines_total);
      assert.equal(s.hit_beats, s.total_beats);
      const segs = scorer.segmentsSince(0);
      assert.ok(segs.length > 0 && segs.length % STRIDE === 0);
      for (let i = 0; i < segs.length; i += STRIDE) assert.equal(segs[i + SegmentField.Hit], 1);
      assert.equal(scorer.push(1, 60, 0.1), PushOutcome.Finished);
      scorer.free();
    }
    song.free();
  }
});

test("silence scores 0", () => {
  const song = load("clean_modern.txt");
  const scorer = new Scorer(song, 1, { difficulty: "hard" });
  scorer.pushBatch(silentFrames(song.voice(1)));
  const s = scorer.finish();
  assert.equal(s.score.total, 0);
  assert.equal(s.hit_beats, 0);
  assert.equal(scorer.segmentCount, 0);
  // no frames at all
  const empty = new Scorer(song, 1);
  assert.equal(empty.finish().score.total, 0);
});

test("incremental reading at 60 fps sees every result once", () => {
  const song = load("clean_modern.txt");
  const voice = song.voice(1);
  const scorer = new Scorer(song, 1, { max_lateness_ms: 120, latency_ms: 0 });
  const frames = perfectFrames(voice);
  const buf = new Float64Array(64 * STRIDE);
  const seen: number[][] = [];
  const lineResults: number[] = [];
  let shownLines = 0;
  let i = 0;
  let provisionalSeen = 0;
  const end = frames[frames.length - 3]! + 500;
  for (let now = frames[0]!; now < end; now += 1000 / 60) {
    // frames captured up to `now` arrive
    const from = i;
    while (i < frames.length && frames[i]! <= now) i += 3;
    if (i > from) scorer.pushBatch(frames.subarray(from, i));
    scorer.advanceTo(now);
    // line popups
    if (scorer.lineResultCount > shownLines) {
      for (const r of scorer.lineResultsSince(shownLines)) lineResults.push(r.line);
      shownLines = scorer.lineResultCount;
    }
    // segments: the last one may have grown, so re-read from it
    const start = Math.max(0, seen.length - 1);
    const n = scorer.writeSegments(start, buf);
    seen.length = start;
    for (let k = 0; k < n; k++) seen.push([...buf.subarray(k * STRIDE, (k + 1) * STRIDE)]);
    if (scorer.provisionalSegments().length > 0) provisionalSeen++;
  }
  const summary = scorer.finish();
  assert.equal(summary.score.total, 10000);
  assert.deepEqual(lineResults, [0, 1, 2]);
  const all = scorer.segmentsSince(0);
  assert.deepEqual(seen.flat(), [...all]);
  assert.ok(provisionalSeen > 10, `provisional segments seen in ${provisionalSeen} frames`);
  const first = scorer.lineResultsSince(0)[0]!;
  assert.equal(first.label, "perfect");
  assert.equal(first.rating, 8);
});

test("errors", () => {
  const song = load("clean_modern.txt");
  assert.throws(() => new Scorer(song, 3), /no voice 3/);
  assert.throws(() => new Scorer(song, 1, { difficulty: "insane" as "hard" }), /difficulty/);
  assert.throws(
    () => new Scorer(song, 1, { nope: true } as unknown as { difficulty: "hard" }),
    /invalid scorer config/,
  );
  const broken = load("broken_bad_version.txt");
  assert.equal(broken.playable, false);
  assert.equal(broken.hasTiming, false);
  assert.ok(broken.diagnostics().some((d) => d.kind === "invalid_header_value" && d.severity === "error"));
  assert.throws(() => new Scorer(broken, 1), /#BPM/);
  assert.ok(Number.isNaN(broken.beatToMs(1)));
});
