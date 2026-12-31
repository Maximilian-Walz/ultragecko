/**
 * Quick song start (web/app/src/playback/audio-engine.ts): a song plays from its decoded
 * head while the whole file decodes, then hands over to the whole buffer at an exact
 * sample frame. This suite proves that the hand-over is sample-exact and the clock
 * continuous:
 *
 * 1. Formats. Generated files of every format the server sniffs (MP3 CBR/VBR/without
 *    Xing/with a big ID3 tag/22 kHz mono, AAC in MP4 with its index first and last, ADTS
 *    AAC, Opus in WebM and Ogg, Vorbis, FLAC, WAV, MP3 in WAV), all from one stereo noise
 *    signal (any misalignment shows). Each is loaded by a real AudioEngine; its head must
 *    be a bit-exact prefix of the whole decode (or the start must fall back to the whole
 *    file, as for an MP4 with its index at the end).
 * 2. Output across the hand-over. Songs are sung through the sing screen with the engine's
 *    output routed through a recorder (AudioWorklet, exact context frames). Every recorded
 *    frame must equal the whole decode's sample at the position the engine's playback
 *    history gives for that frame, bit for bit, before, across and after the hand-over;
 *    also with pause/resume, restart and a seek past the head before the hand-over, with a
 *    head that runs out (stall), and the song clock must not step at the hand-over.
 *    The song plays through the engine's gain ("Even out song volume", the song's loudness
 *    gain): the expected samples are the whole decode's times that gain, rounded to float32
 *    as the GainNode does; one run with the setting off checks gain 1 (unchanged samples).
 * 3. Quitting while the whole file still decodes: nothing is installed later, no errors.
 * 5. Evening out: a quiet and a loud fixture (the same signal 12 dB apart) are sung with the
 *    output recorded; with the setting on their output levels differ by less than 1 dB, with
 *    it off by the original 12 dB.
 * 4. With `--all`, the head check of 1 for every song of `--library` (read only), counted
 *    by format: the evidence for which formats the quick start may use.
 *
 *   node e2e/audio-head-e2e.mts [--library DIR] [--all] [--limit N] [--real N]
 *       [--only formats,output,cases,quit,levels] [--repeat N]
 *   (pnpm audio-head-e2e …)
 *
 * --real N: also run the output test (2, plain start) on N songs per format of --library.
 * Needs ffmpeg with libmp3lame, libopus and libvorbis.
 */
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, closeApp, failureCount, flag, gameWindow, opt, seedPlayer, setSingers, SHELL_DIR, sleep, waitOrFail } from "./lib.mts";

const require = createRequire(import.meta.url);
const given = opt("library");
const ALL = flag("all");
const LIMIT = Number(opt("limit", "0"));
const REAL = Number(opt("real", given ? "1" : "0"));
/** Sections to run (default all): formats, output, cases, quit, levels. */
const ONLY = (opt("only") ?? "formats,output,cases,quit,levels").split(",");
/** Repeats of each plain-start output test. */
const REPEAT = Number(opt("repeat", "1"));

function info(what: string): void {
  console.log(`      ${what}`);
}

// ------------------------------------------------------------------------------- fixtures

interface Fixture {
  name: string;
  file: string;
  args: string[];
  /** The head is expected to be used (else: the start decodes the whole file). */
  head: boolean;
  seconds?: number;
  startMs?: number;
  /** Extra ffmpeg audio filter (the level fixtures). */
  filter?: string;
  /** Not part of the per-format sections (formats, output). */
  levelOnly?: boolean;
}

const FIXTURES: Fixture[] = [
  { name: "mp3 cbr 44k", file: "a.mp3", args: ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "192k"], head: true },
  { name: "mp3 vbr 48k", file: "a.mp3", args: ["-ar", "48000", "-c:a", "libmp3lame", "-q:a", "4"], head: true },
  { name: "mp3 no xing 44k", file: "a.mp3", args: ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k", "-write_xing", "0"], head: true },
  { name: "mp3 id3 cover", file: "a.mp3", args: ["ID3"], head: true },
  { name: "mp3 22k mono", file: "a.mp3", args: ["-ar", "22050", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k"], head: true },
  { name: "aac mp4 faststart", file: "a.m4a", args: ["-ar", "44100", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"], head: true },
  { name: "aac mp4 index last", file: "a.m4a", args: ["-ar", "44100", "-c:a", "aac", "-b:a", "160k"], head: false },
  // The server sniffs ADTS as "unknown": decoded whole (it plays as before).
  { name: "aac adts", file: "a.aac", args: ["-ar", "48000", "-c:a", "aac", "-b:a", "160k", "-f", "adts"], head: false },
  { name: "opus webm", file: "a.webm", args: ["-c:a", "libopus", "-b:a", "128k", "-vn"], head: true },
  { name: "opus ogg", file: "a.opus", args: ["-c:a", "libopus", "-b:a", "128k"], head: true },
  { name: "vorbis ogg", file: "a.ogg", args: ["-ar", "44100", "-c:a", "libvorbis", "-q:a", "5"], head: true },
  { name: "flac", file: "a.flac", args: ["-ar", "44100", "-c:a", "flac"], head: true },
  { name: "wav pcm", file: "a.wav", args: ["-ar", "44100", "-c:a", "pcm_s16le"], head: true },
  { name: "mp3 in wav", file: "a.wav", args: ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "192k"], head: true },
  { name: "short song", file: "a.mp3", args: ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "192k"], head: false, seconds: 25 },
  { name: "late start", file: "a.mp3", args: ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "192k"], head: false, startMs: 60_000 },
  // Section 5: the same signal 12 dB apart. The source measures about −17.7 LUFS with its
  // true peak at −9.3 dBTP, so the quiet one (−23.7 LUFS) needs a +7.7 dB boost (within the
  // +9 dB cap, peaks stay below −1 dBTP) and the loud one (−11.7 LUFS) a 4.3 dB cut.
  { name: "level quiet", file: "a.mp3", args: ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "192k"], head: true, filter: "volume=-6dB", levelOnly: true },
  { name: "level loud", file: "a.mp3", args: ["-ar", "44100", "-c:a", "libmp3lame", "-b:a", "192k"], head: true, filter: "volume=6dB", levelOnly: true },
];
/** Level difference of the level fixtures (dB). */
const LEVEL_GAP_DB = 12;

/** A made-up UltraStar chart: one note every 2 s from 4 s on. */
function chart(title: string, audio: string, seconds: number, startMs?: number): string {
  const bpm = 300; // 4 beats/s at the file's quarter-beat BPM: 1 beat = 50 ms
  const lines = [`#TITLE:${title}`, "#ARTIST:Head Test", `#MP3:${audio}`, `#BPM:${bpm}`, "#GAP:4000"];
  if (startMs !== undefined) lines.push(`#START:${startMs / 1000}`);
  const beats = Math.floor(((seconds - 6) * 1000) / 50);
  for (let b = 0, i = 0; b < beats; b += 40, i++) {
    lines.push(`: ${b} 20 ${i % 5} la`);
    if (i % 4 === 3) lines.push(`- ${b + 30}`);
  }
  lines.push("E", "");
  return lines.join("\n");
}

function makeFixtures(dir: string): void {
  const src = path.join(dir, "source.wav");
  // Stereo noise with a slow tone: no two stretches alike, the channels differ.
  execFileSync("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "anoisesrc=d=90:c=pink:r=48000:a=0.25:s=1",
    "-f", "lavfi", "-i", "anoisesrc=d=90:c=brown:r=48000:a=0.25:s=2",
    "-f", "lavfi", "-i", "sine=f=330:d=90:r=48000",
    "-filter_complex", "[0][2]amix=inputs=2:normalize=0[l];[1][2]amix=inputs=2:normalize=0[r];[l][r]join=inputs=2:channel_layout=stereo[a]",
    "-map", "[a]", "-c:a", "pcm_f32le", src,
  ]);
  for (const f of FIXTURES) {
    const d = path.join(dir, `Head Test - ${f.name}`);
    mkdirSync(d, { recursive: true });
    const out = path.join(d, f.file);
    const len = ["-t", String(f.seconds ?? 85)];
    if (f.args[0] === "ID3") {
      // MP3 with about 800 KiB of cover art in its ID3v2 tag.
      const cover = path.join(dir, "cover.png");
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "nullsrc=s=520x520,geq=random(1)*255:128:128", "-frames:v", "1", "-c:v", "png", cover]);
      execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-i", cover, ...len, "-map", "0:a", "-map", "1:v", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "192k", "-c:v", "copy", "-id3v2_version", "3", "-disposition:v", "attached_pic", out]);
    } else {
      execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, ...len, ...(f.filter ? ["-af", f.filter] : []), ...f.args, out]);
    }
    writeFileSync(path.join(d, `Head Test - ${f.name}.txt`), chart(f.name, f.file, f.seconds ?? 85, f.startMs));
  }
  rmSync(src);
}

// --------------------------------------------------------------------------- page helpers

const PAGE_HELPERS = `
window.__ah = {
  songs: async () => { const out = []; for (let o = 0; ; o += 500) {
    const p = await (await fetch('/api/v1/songs?limit=500&offset=' + o)).json(); out.push(...p.items); if (out.length >= p.total) break; }
    return out; },
  /** Loads a song with a real AudioEngine (as the sing screen does) and compares its head with the whole decode. */
  async headCheck(id) {
    const d = await (await fetch('/api/v1/songs/' + id)).json();
    const url = d.media.audio && d.media.audio.url;
    if (!url) return { id, codec: d.audio_codec, error: 'no audio' };
    const ctx = window.ugMics().ctx;
    const e = new window.ugAudio.AudioEngine(ctx);
    const notes = d.chart.voices.flatMap((v) => v.lines.flatMap((l) => l.notes)).filter((n) => n.end_ms != null);
    const lastNote = notes.length ? Math.max(...notes.map((n) => n.end_ms)) : 0;
    const out = { id, codec: d.audio_codec, fromMs: d.chart.start_ms || 0 };
    const t0 = performance.now();
    try {
      const r = await e.load(url, { fromMs: out.fromMs, roughLengthMs: Math.max(lastNote, d.chart.end_ms || 0), codec: d.audio_codec });
      Object.assign(out, { mode: r.mode, startMs: performance.now() - t0, headBytes: r.headBytes });
      const head = e.head, safe = e.headSafe;
      await e.complete;
      out.completeMs = performance.now() - t0;
      const full = e.full;
      out.fullS = full.duration;
      out.sr = full.sampleRate;
      out.channels = full.numberOfChannels;
      if (head) {
        // Independent of the engine's own check: the first differing frame over the whole head.
        let first = -1;
        for (let c = 0; c < full.numberOfChannels; c++) {
          const a = head.getChannelData(c), b = full.getChannelData(c);
          for (let i = 0; i < head.length; i++) if (a[i] !== b[i] || !Object.is(a[i], b[i])) { if (first < 0 || i < first) first = i; break; }
        }
        Object.assign(out, { headS: head.length / full.sampleRate, safeS: safe / full.sampleRate, firstDiff: first, tailFrames: first < 0 ? 0 : head.length - first,
          exactToSafe: first < 0 || first >= safe, matched: e.handover && e.handover.matched });
      }
    } catch (err) {
      out.error = String(err && err.message || err);
    } finally {
      e.release();
    }
    return out;
  },
  /** An AudioWorklet that records its input with exact context frames and passes it on. */
  async recorder() {
    const ctx = window.ugMics().ctx;
    if (!window.__ahRecLoaded) {
      const code = "class R extends AudioWorkletProcessor { constructor() { super(); this.on = false; this.port.onmessage = (e) => { this.on = e.data; }; }" +
        " process(inputs, outputs) { const i = inputs[0]; if (this.on) this.port.postMessage({ f: currentFrame, c: i.length ? i.map((x) => x.slice()) : null });" +
        " for (let c = 0; c < outputs[0].length; c++) if (i[c]) outputs[0][c].set(i[c]); return true; } } registerProcessor('ah-rec', R);";
      await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      window.__ahRecLoaded = true;
    }
    const node = new AudioWorkletNode(ctx, 'ah-rec', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    node.connect(ctx.destination);
    const blocks = [];
    node.port.onmessage = (e) => blocks.push(e.data);
    return { node, blocks, start() { node.port.postMessage(true); }, stop() { node.port.postMessage(false); } };
  },
  /**
   * Checks every recorded frame against the whole decode at the song position the engine's
   * history gives for it. Frames outside every segment must be silent, except just after a
   * stop (the stop takes effect at the next render quantum), where the stopped segment may
   * still continue exactly.
   */
  verify(rec, engine) {
    const full = engine.full, sr = engine.ctx.sampleRate, nch = full.numberOfChannels;
    // Rounded: a stop at frame F is stored as F / sr, which can come back as F + 2e-10
    // (seen: the frame where the source has stopped counted as inside its segment).
    const segs = engine.history.map((s) => ({ s0: Math.round(s.ctxStart * sr), s1: s.ctxEnd === Infinity ? Infinity : Math.round(s.ctxEnd * sr), p0: Math.round(s.songMs * sr / 1000) }));
    const data = [...Array(nch).keys()].map((c) => full.getChannelData(c));
    // The song's gain: a GainNode multiplies each float32 sample by its float32 gain.
    const g = Math.fround(engine.gain);
    const at = (p, c) => (p >= 0 && p < full.length ? (g === 1 ? data[Math.min(c, nch - 1)][p] : Math.fround(data[Math.min(c, nch - 1)][p] * g)) : 0);
    const r = { frames: 0, exact: 0, silent: 0, tail: 0, bad: 0, firstBad: null, from: rec.blocks.length ? rec.blocks[0].f : 0, to: 0, inSegments: 0, gain: g, sumSq: 0 };
    // The worklet runs once per render quantum, so block n starts 128·n frames after block 0.
    // Its \`currentFrame\` is occasionally stale (measured: a label repeats and the next one
    // skips a quantum), so frames are counted, anchored at the label most blocks agree on.
    r.labelSteps = {};
    for (let k = 1; k < rec.blocks.length; k++) { const d = rec.blocks[k].f - rec.blocks[k - 1].f; r.labelSteps[d] = (r.labelSteps[d] || 0) + 1; }
    const votes = new Map();
    rec.blocks.forEach((b, n) => votes.set(b.f - 128 * n, (votes.get(b.f - 128 * n) || 0) + 1));
    const base = [...votes].sort((x, y) => y[1] - x[1])[0]?.[0] ?? 0;
    r.labelAgreement = rec.blocks.length ? votes.get(base) / rec.blocks.length : 1;
    rec.blocks.forEach((b, n) => (b.f = base + 128 * n));
    const earliest = segs.length ? Math.min(...segs.map((s) => s.s0)) : Infinity;
    for (const b of rec.blocks) {
      for (let i = 0; i < 128; i++) {
        const f = b.f + i;
        r.to = f;
        if (f < earliest) continue; // before this song's history (earlier blocks)
        r.frames++;
        const seg = segs.find((s) => f >= s.s0 && f < s.s1);
        const v = (c) => (b.c ? b.c[Math.min(c, b.c.length - 1)][i] : 0);
        if (seg) {
          r.inSegments++;
          const p = seg.p0 + (f - seg.s0);
          let ok = true;
          for (let c = 0; c < nch; c++) { if (!Object.is(v(c), at(p, c)) && v(c) !== at(p, c)) ok = false; r.sumSq += v(c) * v(c) / nch; }
          if (ok) r.exact++;
          else {
            r.bad++;
            (r.badBlocks ??= []).length < 20 && !r.badBlocks.includes(b.f) && r.badBlocks.push(b.f);
            if (!r.firstBad) {
              // Where in the song the recorded quantum really is (diagnostics).
              let found = null;
              if (b.c) for (let q = Math.max(0, p - i - 96000); q < Math.min(full.length - 128, p - i + 96000) && found === null; q++) {
                let m = true; for (let j = 0; j < 128 && m; j++) if (data[0][q + j] !== b.c[0][j]) m = false;
                if (m) found = q;
              }
              r.firstBad = { f, i, p, blockStartsAt: found, shiftFrames: found === null ? null : found - (p - i), got: [v(0), v(1)], want: [at(p, 0), at(p, 1)] };
            }
          }
          continue;
        }
        let silent = true;
        for (let c = 0; c < nch; c++) if (v(c) !== 0) silent = false;
        if (silent) { r.silent++; continue; }
        const prev = segs.find((s) => s.s1 !== Infinity && f >= s.s1 && f < s.s1 + 0.06 * sr && (() => { const p = s.p0 + (f - s.s0); for (let c = 0; c < nch; c++) if (v(c) !== at(p, c)) return false; return true; })());
        if (prev) r.tail++;
        else { r.bad++; if (!r.firstBad) r.firstBad = { f, outside: true, got: [v(0), v(1)] }; }
      }
    }
    return r;
  },
};
`;

interface SingRun {
  verify: { frames: number; exact: number; silent: number; tail: number; bad: number; inSegments: number; firstBad: unknown; labelSteps?: unknown; labelAgreement: number; gain: number; sumSq: number };
  handover: { ctxTime: number | null; songMs: number | null; matched: boolean | null } | null;
  mode: string;
  stalls: number;
  segments: number;
  clock: { maxStepMs: number; p50StepMs: number; minDelta: number; samples: number; atHandover: number | null; mapOk: boolean };
  errors: string[];
}

/**
 * Sings `id` with the engine's output recorded; `script` runs in the page after playback
 * starts (gets the screen `s`); recording ends `tailMs` after the whole buffer took over.
 */
async function singRecorded(page: Page, id: string, opts: { delayFullMs?: number; script?: string; tailMs?: number; untilMs?: number } = {}): Promise<SingRun> {
  return (await page.evaluate(`(async () => {
    const A = window.ugAudio.AudioEngine;
    A.testFullDelayMs = ${opts.delayFullMs ?? 0};
    const rec = await window.__ah.recorder();
    const errors = [];
    const onErr = (e) => errors.push(String(e.message || e.reason || e));
    window.addEventListener('error', onErr); window.addEventListener('unhandledrejection', onErr);
    rec.start();
    const s = window.ugApp.sing(${JSON.stringify(id)}, { startAt: async (scr) => { scr.engine.output = rec.node; return undefined; } });
    try {
      const t0 = performance.now();
      while (s.state !== 'playing' && s.state !== 'error' && performance.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 5));
      if (s.state !== 'playing') throw new Error('song did not start: ' + s.state);
      const e = s.engine;
      // The song clock at every animation frame (perf time, smoothed and raw song time).
      const clock = []; let sampling = true;
      (function f(t) { if (!sampling) return; const now = performance.now(); clock.push([now, e.songTimeMs(now), e.rawSongTimeMs(now), e.playing ? 1 : 0, e.audibleCtxAtPerf(now)]); requestAnimationFrame(f); })();
      ${opts.script ?? ""}
      await e.complete;
      const until = performance.now() + ${opts.tailMs ?? 1500};
      while (performance.now() < until || (${opts.untilMs ?? 0} && e.songTimeMs() < ${opts.untilMs ?? 0} && performance.now() - t0 < 60000)) await new Promise((r) => setTimeout(r, 20));
      sampling = false;
      rec.stop();
      await new Promise((r) => setTimeout(r, 100));
      const v = window.__ah.verify(rec, e);
      // Clock continuity: the smoothed song time against the wall clock, frame to frame, while playing.
      let maxStep = 0, minDelta = Infinity, atHandover = null; const steps = [];
      const h = e.handover;
      for (let i = 1; i < clock.length; i++) {
        const [p0, s0, , pl0] = clock[i - 1], [p1, s1, , pl1, a1] = clock[i];
        if (!pl0 || !pl1) continue;
        const step = Math.abs((s1 - s0) - (p1 - p0));
        if (h && h.ctxTime !== null && atHandover === null && a1 >= h.ctxTime) atHandover = step;
        // The first second (the clock locking on) and seeks (jumps on purpose) do not count.
        if (step < 500 && p1 - clock[0][0] > 1000) { maxStep = Math.max(maxStep, step); steps.push(step); }
        minDelta = Math.min(minDelta, s1 - s0);
      }
      const mapOk = !h || h.ctxTime === null || Math.abs(e.songMsAtCtx(h.ctxTime) - h.songMs) < 1e-6 && Math.abs(e.songMsAtCtx(h.ctxTime - 1 / e.ctx.sampleRate) - (h.songMs - 1000 / e.ctx.sampleRate)) < 1e-6;
      return { verify: v, handover: h && { ctxTime: h.ctxTime, songMs: h.songMs, matched: h.matched }, mode: s.audioStart && s.audioStart.mode, stalls: e.stalls, segments: e.history.length,
        clock: { maxStepMs: maxStep, p50StepMs: steps.sort((a, b) => a - b)[steps.length >> 1] ?? NaN, minDelta, samples: clock.length, atHandover, mapOk }, errors };
    } finally {
      A.testFullDelayMs = 0;
      window.removeEventListener('error', onErr); window.removeEventListener('unhandledrejection', onErr);
      rec.node.disconnect();
      window.ugApp.show(window.ugApp.select);
    }
  })()`)) as SingRun;
}

function reportRun(label: string, r: SingRun, expect: { handover?: boolean; stalls?: number; segments?: number } = {}): void {
  const v = r.verify;
  info(`${label}: gain ${v.gain === 1 ? "1" : `${(20 * Math.log10(v.gain)).toFixed(2)} dB`}, mode ${r.mode}, ${v.frames} frames recorded, ${v.exact} exact, ${v.silent} silent, ${v.tail} stop tail, ${v.bad} wrong; segments ${r.segments}; hand-over ${r.handover ? `at ${r.handover.songMs?.toFixed(1)} ms song time` : "none"}; song clock vs wall clock per frame: p50 ${r.clock.p50StepMs.toFixed(2)} / max ${r.clock.maxStepMs.toFixed(2)} ms, at the hand-over ${r.clock.atHandover?.toFixed(2) ?? "–"} ms`);
  check(v.bad === 0 && v.exact > 48_000, `${label}: every recorded frame is the whole decode's sample (times the song's gain) at the clock's position (bit-exact)`, v.firstBad ? { firstBad: v.firstBad, labelSteps: v.labelSteps } : "");
  if (expect.handover !== false) {
    check(!!r.handover && r.handover.ctxTime !== null && r.handover.matched === true, `${label}: the hand-over happened inside the recording and the head matched`, r.handover ?? "no hand-over");
    check(r.clock.mapOk, `${label}: the playback history maps the hand-over frame and the one before it continuously`);
    check(r.clock.atHandover !== null && r.clock.atHandover < 2, `${label}: the song clock does not step at the hand-over`, `${r.clock.atHandover?.toFixed(3)} ms`);
  }
  if (expect.stalls !== undefined) check(r.stalls === expect.stalls, `${label}: ${expect.stalls} stall(s)`, r.stalls);
  if (expect.segments !== undefined) check(r.segments === expect.segments, `${label}: ${expect.segments} playback segment(s)`, r.segments);
  check(r.errors.length === 0, `${label}: no page errors`, r.errors.join("; "));
}

async function songIdByTitle(page: Page, title: string): Promise<string> {
  const songs = (await page.evaluate("window.__ah.songs()")) as { id: string; title: string }[];
  const s = songs.find((x) => x.title === title);
  if (!s) throw new Error(`fixture "${title}" not in the library`);
  return s.id;
}

// ----------------------------------------------------------------------------------- main

async function main(): Promise<void> {
  const work = mkdtempSync(path.join(tmpdir(), "ug-audio-head-"));
  seedPlayer(path.join(work, "data"));
  const fixtures = path.join(work, "fixtures");
  mkdirSync(fixtures);
  makeFixtures(fixtures);
  info(`fixtures in ${fixtures}`);
  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      executablePath: require("electron") as unknown as string,
      args: [
        SHELL_DIR,
        "--automation",
        "--library",
        fixtures,
        ...(given ? ["--library", path.resolve(given)] : []),
        "--data-dir",
        path.join(work, "data"),
        "--inactive",
        "--window-size=1280x720",
        "--use-fake-device-for-media-stream",
        "--mute-audio",
      ],
      cwd: SHELL_DIR,
      timeout: 60_000,
    });
    let page = await gameWindow(app);
    // The recorder is an AudioWorklet module from a blob: URL, which the UI's CSP forbids.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setBypassCSP", { enabled: true });
    await page.reload();
    page = await gameWindow(app);
    page.on("pageerror", (e) => check(false, `[page exception] ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error" || m.type() === "warning") info(`[page ${m.type()}] ${m.text()}`);
    });
    await waitOrFail(page, "!!(window.ugApp && window.ugMics && window.ugAudio)", "the game UI", 30_000);
    await page.evaluate(PAGE_HELPERS);
    await waitOrFail(page, "fetch('/api/v1/scan').then((r) => r.json()).then((s) => !s.running && !!s.last)", "the library scan", 600_000);
    await page.evaluate("window.ugSettings.update({ effects: 'off' })");
    await setSingers(page, [["P1", null, "medium"]]);

    // 1. Formats.
    if (ONLY.includes("formats")) console.log("\n# 1. Head vs whole decode, per format (generated files)");
    for (const f of ONLY.includes("formats") ? FIXTURES.filter((x) => !x.levelOnly) : []) {
      const id = await songIdByTitle(page, f.name);
      const r = (await page.evaluate(`window.__ah.headCheck(${JSON.stringify(id)})`)) as Record<string, number | string | boolean | null>;
      info(`${f.name}: ${JSON.stringify(r)}`);
      if (f.head) {
        check(r.mode === "head" && r.exactToSafe === true && r.matched === true, `${f.name} (${r.codec}): starts from the head, a bit-exact prefix of the whole decode`, { tailFrames: r.tailFrames, error: r.error });
      } else {
        check(r.mode === "full" && !r.error, `${f.name} (${r.codec}): decodes the whole file first`, { mode: r.mode, error: r.error });
      }
    }

    // 2. Output across the hand-over.
    if (ONLY.includes("output")) console.log("\n# 2. Engine output across the hand-over (recorded, frame by frame)");
    // The songs' loudness gains (section 5 too): wait for the server's measurement after the scan.
    await waitOrFail(
      page,
      "window.__ah.songs().then((l) => l.filter((s) => s.artist === 'Head Test' && s.title !== 'mp3 in wav').every((s) => s.loudness_lufs != null))",
      "the loudness measurement of the fixtures",
      300_000,
    );
    for (const f of ONLY.includes("output") ? FIXTURES.filter((x) => x.head && !x.levelOnly) : []) {
      const id = await songIdByTitle(page, f.name);
      for (let i = 0; i < REPEAT; i++) reportRun(`${f.name}, plain start`, await singRecorded(page, id), { segments: 1 });
    }
    const mp3 = await songIdByTitle(page, "mp3 cbr 44k");
    if (ONLY.includes("cases")) {
    reportRun(
      "pause and resume on the head",
      await singRecorded(page, mp3, { delayFullMs: 3000, script: "await new Promise((r) => setTimeout(r, 1000)); s.pause(false); await new Promise((r) => setTimeout(r, 500)); s.resume();" }),
      { segments: 2 },
    );
    reportRun(
      "restart from the pause menu on the head",
      await singRecorded(page, mp3, { delayFullMs: 3000, script: "await new Promise((r) => setTimeout(r, 1200)); s.pause(true); await new Promise((r) => setTimeout(r, 300)); s.choosePause(1);" }),
      { segments: 2 },
    );
    const seek = await singRecorded(page, mp3, {
      delayFullMs: 3000,
      script: "await new Promise((r) => setTimeout(r, 1000)); window.__ahSeekAt = e.songTimeMs(); void e.seek(50000); window.__ahPlayingAfterSeek = e.playing;",
    });
    reportRun("seek beyond the head before the whole buffer", seek, { handover: false, segments: 2 });
    check(seek.handover !== null && seek.handover.ctxTime === null, "seek beyond the head: the waiting seek starts the whole buffer itself (no hand-over)", seek.handover);
    reportRun(
      "seek back within the head",
      await singRecorded(page, mp3, { delayFullMs: 3000, script: "await new Promise((r) => setTimeout(r, 2500)); void e.seek(500);" }),
      { segments: 2 },
    );
    const stall = await singRecorded(page, mp3, { delayFullMs: 27_000, tailMs: 1500 });
    reportRun("the head runs out before the whole buffer (stall)", stall, { handover: false, stalls: 1, segments: 2 });
    // With "Even out song volume" off the samples are the decode's, unchanged (gain 1).
    await page.evaluate("window.ugSettings.update({ evenVolume: false })");
    const off = await singRecorded(page, mp3, { delayFullMs: 3000 });
    await page.evaluate("window.ugSettings.update({ evenVolume: true })");
    check(off.verify.gain === 1, "even out song volume off: gain 1", off.verify.gain);
    reportRun("even out song volume off", off, { segments: 1 });
    }

    // 5. Evening out: the output level of a quiet and a loud song.
    if (ONLY.includes("levels")) {
      console.log("\n# 5. Output level of a quiet and a loud song, evening out on and off");
      const quiet = await songIdByTitle(page, "level quiet");
      const loud = await songIdByTitle(page, "level loud");
      const level = (r: SingRun) => 10 * Math.log10(r.verify.sumSq / Math.max(1, r.verify.inSegments));
      const levels: Record<string, number[]> = {};
      for (const on of [true, false]) {
        await page.evaluate(`window.ugSettings.update({ evenVolume: ${on} })`);
        const runs = [await singRecorded(page, quiet), await singRecorded(page, loud)];
        runs.forEach((r, i) => reportRun(`${on ? "on" : "off"}, ${i ? "loud" : "quiet"} song`, r, { segments: 1 }));
        levels[on ? "on" : "off"] = runs.map(level);
        info(`evening out ${on ? "on" : "off"}: output level quiet ${levels[on ? "on" : "off"][0].toFixed(2)} dB, loud ${levels[on ? "on" : "off"][1].toFixed(2)} dB (gains ${runs.map((r) => (20 * Math.log10(r.verify.gain)).toFixed(2)).join(", ")} dB)`);
      }
      await page.evaluate("window.ugSettings.update({ evenVolume: true })");
      const dOn = Math.abs(levels.on[1] - levels.on[0]);
      const dOff = levels.off[1] - levels.off[0];
      check(dOn < 1, "on: the quiet and the loud song come out within 1 dB of each other", `${dOn.toFixed(2)} dB`);
      check(Math.abs(dOff - LEVEL_GAP_DB) < 0.5, `off: they come out ${LEVEL_GAP_DB} dB apart, as in the files`, `${dOff.toFixed(2)} dB`);
    }

    // 3. Quit while the whole file still decodes.
    if (ONLY.includes("quit")) {
    console.log("\n# 3. Quitting during the background decode");
    const quit = (await page.evaluate(`(async () => {
      const A = window.ugAudio.AudioEngine; A.testFullDelayMs = 2500;
      const errors = []; const onErr = (e) => errors.push(String(e.message || e.reason || e));
      window.addEventListener('error', onErr); window.addEventListener('unhandledrejection', onErr);
      const s = window.ugApp.sing(${JSON.stringify(mp3)});
      const t0 = performance.now();
      while (s.state !== 'playing' && performance.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 5));
      const mode = s.audioStart && s.audioStart.mode;
      await new Promise((r) => setTimeout(r, 300));
      window.ugApp.show(window.ugApp.select);
      await new Promise((r) => setTimeout(r, 4000));
      A.testFullDelayMs = 0;
      window.removeEventListener('error', onErr); window.removeEventListener('unhandledrejection', onErr);
      return { mode, buffer: !!s.engine.audioBuffer, handover: s.engine.handover, completeMs: s.loadTimes.audioCompleteMs ?? null, playing: s.engine.playing, state: s.state, current: window.ugApp.current === window.ugApp.select, errors };
    })()`)) as Record<string, unknown>;
    info(JSON.stringify(quit));
    check(quit.mode === "head" && !quit.buffer && quit.handover === null && quit.completeMs === null && !quit.playing && quit.current && (quit.errors as string[]).length === 0,
      "quit while the whole file decodes: the late decode is dropped (no buffer kept, nothing installed, no error, song select stays)", quit);
    }

    // Real songs: the output test on a few songs per format.
    if (given && REAL > 0) {
      console.log(`\n# 2b. Engine output across the hand-over, ${REAL} real song(s) per format`);
      const songs = (await page.evaluate("window.__ah.songs()")) as { id: string; artist: string; playable: boolean; audio_codec: string | null; duet: boolean; notes_end_ms: number | null }[];
      const real = songs.filter((s) => s.artist !== "Head Test" && s.playable && !s.duet && (s.notes_end_ms ?? 0) > 90_000);
      const byCodec = new Map<string, typeof real>();
      for (const s of real) byCodec.set(s.audio_codec ?? "?", [...(byCodec.get(s.audio_codec ?? "?") ?? []), s]);
      for (const [codec, list] of byCodec) {
        let done = 0;
        for (const s of list) {
          if (done >= REAL) break;
          let r: SingRun;
          try {
            r = await singRecorded(page, s.id);
          } catch (e) {
            // A file the browser cannot decode at all fails as it always did (error card).
            info(`real ${codec} song ${s.id}: ${String(e).split("\n")[0]} (skipped)`);
            continue;
          }
          reportRun(`real ${codec} song`, r, { segments: 1 });
          done++;
        }
      }
    }

    // 4. Every song of the library.
    if (ALL && given) {
      console.log("\n# 4. Head vs whole decode, every song of the library");
      const songs = ((await page.evaluate("window.__ah.songs()")) as { id: string; artist: string; playable: boolean }[]).filter((s) => s.artist !== "Head Test" && s.playable);
      const list = LIMIT ? songs.slice(0, LIMIT) : songs;
      type Row = Record<string, number | string | boolean | null | undefined>;
      const rows: Row[] = [];
      const t0 = Date.now();
      for (let i = 0; i < list.length; i++) {
        rows.push((await page.evaluate(`window.__ah.headCheck(${JSON.stringify(list[i].id)})`)) as Row);
        if ((i + 1) % 100 === 0) info(`${i + 1}/${list.length} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
      }
      writeFileSync(path.join(work, "all.json"), JSON.stringify(rows));
      const by = new Map<string, Row[]>();
      for (const r of rows) by.set(String(r.codec), [...(by.get(String(r.codec)) ?? []), r]);
      console.log("\n| format | songs | head start | head exact to its safe end | head ≠ whole | whole first (short, late start, head failed) | not decodable | max untrusted tail frames |");
      console.log("| --- | --- | --- | --- | --- | --- | --- | --- |");
      let mismatched = 0;
      for (const [codec, rs] of [...by].sort((a, b) => b[1].length - a[1].length)) {
        const head = rs.filter((r) => r.mode === "head");
        const exact = head.filter((r) => r.exactToSafe === true && r.matched === true);
        const bad = head.filter((r) => !(r.exactToSafe === true && r.matched === true));
        mismatched += bad.length;
        const err = rs.filter((r) => r.error);
        const full = rs.filter((r) => r.mode === "full");
        const tail = Math.max(0, ...head.map((r) => Number(r.tailFrames) || 0));
        console.log(`| ${codec} | ${rs.length} | ${head.length} | ${exact.length} | ${bad.length} | ${full.length} | ${err.length} | ${tail} |`);
      }
      const starts = rows.filter((r) => r.mode === "head").map((r) => Number(r.startMs)).sort((a, b) => a - b);
      info(`playable from the head after (load → playable, ms) p50 ${starts[starts.length >> 1]?.toFixed(0)} / p95 ${starts[Math.floor(starts.length * 0.95)]?.toFixed(0)} / max ${starts[starts.length - 1]?.toFixed(0)}`);
      for (const r of rows.filter((x) => x.error)) info(`not decodable: ${r.id} (${r.codec}): ${r.error}`);
      check(mismatched === 0, `every head start of the library is a bit-exact prefix of the whole decode (${rows.length} songs)`, mismatched);
    }
  } finally {
    if (app) await closeApp(app);
    rmSync(work, { recursive: true, force: true });
  }
  console.log(failureCount() ? `\n${failureCount()} check(s) FAILED` : "\nall checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
