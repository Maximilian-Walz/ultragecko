/**
 * End-to-end test of singing and scoring with a synthesized "perfect singer", through the
 * real microphone paths:
 *
 *  - local: Chromium's fake capture device plays a stereo WAV
 *    (`--use-fake-device-for-media-stream --use-file-for-fake-audio-capture`), captured by
 *    the game exactly like a USB mic (getUserMedia → AudioWorklet pitch detector, L/R
 *    split into two mics);
 *  - phone: a headless Chromium opens the phone page (the server's advertised https URL)
 *    with its own fake capture WAV, and its frames come through the server's relay.
 *
 *   node e2e/sing-e2e.mts [--library /path/to/Songs] [--shots DIR] [--skip-phone] [--skip-local] [--display]
 *
 * Needs the built server, UI, phone page and shell (see CONTRIBUTING.md). Default library:
 * the generated demo library (testdata/generated/demo-library, generated if missing); then
 * three fixture copies of demo songs are made in a temp folder (served as a second library):
 * one with its first notes removed (a long intro to skip), one with its last 25 s of notes
 * removed (a long outro) and a duet with a 15 s break. Any other library is only read.
 *
 * Fake capture starts playing its file when the device is opened, at a moment the test
 * does not control. So each part of a recording starts with a marker: N short tones at
 * B5 (MIDI 83, a pitch no sung part uses: song notes are folded into MIDI 48–72). The
 * test finds marker N in the mic frames the game received (in the game's reference
 * clock, see docs/mic-timing.md) and schedules the song (or the calibration) to start
 * exactly when the part's content arrives: content at a known distance after the marker
 * then lines up with song time. Any constant error of that alignment (detector delay of
 * markers vs. sung notes) shows up as lost points or as a calibration residual.
 *
 * Checks (song: --song-txt, default Kip Moonwater – Cricket Season of the demo library,
 * or The Hobbit OST – Misty Mountains for any other library):
 *  - perfect singing scores near 10000 on Hard; a semitone too high fails Hard and passes
 *    Medium and Easy;
 *  - the lane gecko: a perfect singer's reaches the streak pose (notes hit in a row), a
 *    semitone sharp one on Hard never does; results with 4 and 2 players show last place
 *    in the disappointed pose (unless its title is Neon legend or Ultragecko: triumph);
 *  - singing 300 ms late loses points; calibration (tones delayed by the same 300 ms)
 *    measures it, and with the measured offset the points come back;
 *  - skip intro / skip break, free seeking (practice: no highscores, every beat decided
 *    exactly once), "Finish song" (results + highscores), duet parts;
 *  - skip outro (four players: the hint never covers a lane): offered 2.5 s after the last
 *    note, not while paused, ends the song as if played out (results, highscores, every
 *    beat decided, the results music, the queue's "now playing" cleared);
 *  - interface sounds: none while the song plays, the pause menu's move / confirm / back;
 *  - phone: perfect / semitone / 300 ms late + calibration, and a dropped connection
 *    mid-song (reconnects, singing continues to score);
 *  - hidden window: while the window is hidden (no animation frames), scoring keeps
 *    advancing (the sing screen's stall watchdog) and a song that ends goes to the results;
 *  - pitch dot: a hum in the intro fixture shows on the waiting playhead folded to the first
 *    note, silence / the setting Off / the pause menu hide it; with 4, 2 and 3 (phone)
 *    players it stays on the playhead inside the lane and sits on the tube exactly when the
 *    scorer accepts the singing;
 *  - freestyle (not graded) notes look unscored: in a line mixing both, freestyle syllables
 *    are italic and as bright as scored ones ahead of the playhead, wipe left to right like
 *    them but to periwinkle, never pink; on the song overview a mixed line is one solid
 *    block; in a rap song with many tiny freestyle notes nothing is drawn per note, and its
 *    (almost) all-freestyle lines are thin bands;
 * Screenshots: mic setup, sing with 1/2/3/4 players, pitch dot in the intro, duet, results,
 * song select.
 */
import { _electron as electron, chromium, type ElectronApplication, type Page } from "playwright-core";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { GameSong, initSync, type VoiceChart } from "../../web/game-wasm/pkg/game.js";
import { BURSTS, burstSample, CALIBRATION_MS } from "../../web/app/src/mics/calibration-schedule.ts";
import { automate, check, closeApp, failureCount, findChromium, flag, gameWindow, library, opt, ROOT, seedPlayer, setSingers, SHELL_DIR, sleep, type TestSinger, waitFor, waitOrFail } from "./lib.mts";

const require = createRequire(import.meta.url);

const lib = library();
// Defaults: a demo song (scripts/gen-demo-library.py), else the developer's library.
const SONG_TXT = opt("song-txt", lib.demo ? "Kip Moonwater - Cricket Season/Kip Moonwater - Cricket Season.txt" : "The Hobbit OST - Misty Mountains/The Hobbit OST - Misty Mountains.txt")!;
const SONG_Q = opt("song", lib.demo ? "cricket season" : "misty mountains")!;
/** Demo songs have short intros and duets without long breaks: fixture copies supply them. */
const FIXTURES = lib.demo && !opt("duet-song") && !opt("intro-song");
const DUET_Q = opt("duet-song", FIXTURES ? "duetbreaktest" : "hakuna matata")!;
/** Practice run (skip intro, seeking): a song with an intro over 10 s. */
const INTRO_Q = opt("intro-song", FIXTURES ? "longintrotest" : SONG_Q)!;
/** Skip outro: a song whose last note is followed by more than 12.5 s of music (none given: not tested). */
const OUTRO_Q = opt("outro-song", FIXTURES ? "longoutrotest" : undefined);
/** A song whose lines mix scored and freestyle notes (demo: Synthia Rowe – Laser Garden). */
const FREE_Q = opt("freestyle-song", lib.demo ? "laser garden" : undefined);
/** A song with hundreds of tiny freestyle notes between scored ones, and freestyle lines (demo: Quickstep Komodo – Rapid Tongue). */
const RAP_Q = opt("rap-song", lib.demo ? "rapid tongue" : undefined);
const shots = path.resolve(opt("shots", path.join(ROOT, "testdata/generated/sing-e2e-shots"))!);
const size = opt("size", "1280x720")!;
mkdirSync(shots, { recursive: true });

/**
 * A copy of the demo song folder `name` in `root` (media symlinked) whose notes starting in
 * [fromMs, toMs) are removed (both voices of a duet), titled "<title> <tag>".
 */
function fixtureCopy(root: string, name: string, tag: string, range: (s: GameSong) => [number, number]): void {
  const src = path.join(lib.dir, name);
  const files = readdirSync(src);
  const txt = files.find((f) => /\.txt$/i.test(f))!;
  const raw = readFileSync(path.join(src, txt));
  const song = GameSong.parse(raw);
  const [fromMs, toMs] = range(song);
  const beats: number[] = [];
  for (const v of song.voiceNumbers) for (const l of song.voice(v).lines) for (const n of l.notes) if (n.start_ms !== null) beats.push(n.start_ms, n.start_beat);
  let bFrom = Infinity;
  let bTo = Infinity;
  for (let i = 0; i < beats.length; i += 2) {
    if (beats[i] >= fromMs) bFrom = Math.min(bFrom, beats[i + 1]);
    if (beats[i] >= toMs) bTo = Math.min(bTo, beats[i + 1]);
  }
  if (fromMs <= 0) bFrom = -Infinity;
  const dir = path.join(root, `${name} (${tag})`);
  mkdirSync(dir, { recursive: true });
  for (const f of files) if (f !== txt) symlinkSync(path.join(src, f), path.join(dir, f));
  const out = raw
    .toString("latin1")
    .split(/\r?\n/)
    .filter((line) => {
      const m = /^([:*FRG-])\s*(-?\d+)/.exec(line);
      if (!m) return true;
      const b = Number(m[2]);
      return !(b >= bFrom && b < bTo);
    })
    .map((line) => line.replace(/^#TITLE:(.*?)$/i, `#TITLE:$1 ${tag}`))
    .join("\n");
  writeFileSync(path.join(dir, txt), out, "latin1");
  info(`fixture ${dir}: notes ${(fromMs / 1000).toFixed(1)}–${(toMs / 1000).toFixed(1)} s removed (beats ${bFrom}–${bTo})`);
}

function info(what: string): void {
  console.log(`      ${what}`);
}

// ---------------------------------------------------------------------------- recordings

const SR = 48_000;
const MARK_MIDI = 83;
const MARK_TONE_S = 0.25;
const MARK_PERIOD_S = 0.5;
/** Content starts this long after the marker's last tone. */
const MARK_TO_CONTENT_S = 2.5;

class Recording {
  readonly ch: Float32Array[];
  pos = 0;
  constructor(seconds: number, channels: number) {
    this.ch = Array.from({ length: channels }, () => new Float32Array(Math.ceil(seconds * SR)));
  }
  get seconds(): number {
    return this.ch[0].length / SR;
  }
  /** A tone with a few harmonics and 8 ms fades. */
  tone(c: number, startS: number, durS: number, midi: number, amp = 0.35): void {
    const f = 440 * 2 ** ((midi - 69) / 12);
    const a = Math.round(startS * SR);
    const n = Math.round(durS * SR);
    const buf = this.ch[c];
    for (let i = 0; i < n && a + i < buf.length; i++) {
      const t = i / SR;
      const fade = Math.min(1, t / 0.008, (durS - t) / 0.008);
      const w = 2 * Math.PI * f * t;
      buf[a + i] += amp * fade * (0.6 * Math.sin(w) + 0.25 * Math.sin(2 * w) + 0.1 * Math.sin(3 * w));
    }
  }
  /**
   * A more voice-like note: starts a semitone low and scoops up over 80 ms, vibrato ±50
   * cents at 5.5 Hz (fading in), a few harmonics, slight tremolo and breathy noise.
   */
  voice(c: number, startS: number, durS: number, midi: number, amp = 0.3): void {
    const f0 = 440 * 2 ** ((midi - 69) / 12);
    const a = Math.round(startS * SR);
    const n = Math.round(durS * SR);
    const buf = this.ch[c];
    let phase = 0;
    let noise = 0;
    const vibPhase = Math.random() * 2 * Math.PI;
    for (let i = 0; i < n && a + i < buf.length; i++) {
      const t = i / SR;
      const scoop = -100 * Math.max(0, 1 - t / 0.08);
      const vib = 50 * Math.sin(2 * Math.PI * 5.5 * t + vibPhase) * Math.min(1, t / 0.15);
      phase += (2 * Math.PI * f0 * 2 ** ((scoop + vib) / 1200)) / SR;
      const env = Math.min(1, t / 0.02, (durS - t) / 0.03) * (1 + 0.08 * Math.sin(2 * Math.PI * 3.1 * t));
      noise = noise * 0.7 + (Math.random() * 2 - 1) * 0.3;
      buf[a + i] +=
        amp * env * (0.55 * Math.sin(phase) + 0.3 * Math.sin(2 * phase) + 0.15 * Math.sin(3 * phase) + 0.08 * Math.sin(4 * phase) + 0.12 * noise);
    }
  }
  /** Marker `id` on all channels at the current position; returns the WAV time of its first tone's centre. */
  marker(id: number): number {
    for (let k = 0; k < id; k++) for (let c = 0; c < this.ch.length; c++) this.tone(c, this.pos + k * MARK_PERIOD_S, MARK_TONE_S, MARK_MIDI, 0.3);
    const centre = this.pos + MARK_TONE_S / 2;
    this.pos += (id - 1) * MARK_PERIOD_S + MARK_TONE_S + MARK_TO_CONTENT_S;
    return centre;
  }
  writeWav(file: string): void {
    const n = this.ch[0].length;
    const chs = this.ch.length;
    const out = Buffer.alloc(44 + n * chs * 2);
    out.write("RIFF", 0);
    out.writeUInt32LE(36 + n * chs * 2, 4);
    out.write("WAVEfmt ", 8);
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(chs, 22);
    out.writeUInt32LE(SR, 24);
    out.writeUInt32LE(SR * chs * 2, 28);
    out.writeUInt16LE(chs * 2, 32);
    out.writeUInt16LE(16, 34);
    out.write("data", 36);
    out.writeUInt32LE(n * chs * 2, 40);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < chs; c++) {
        const v = Math.max(-1, Math.min(1, this.ch[c][i]));
        out.writeInt16LE(Math.round(v * 32767), 44 + (i * chs + c) * 2);
      }
    }
    writeFileSync(file, out);
  }
}

/** Part of a recording: where its marker and content are, for aligning playback. */
interface Part {
  id: number;
  /** Seconds from the marker's first tone centre to the content start. */
  contentOffsetS: number;
}

interface Excerpt {
  fromMs: number;
  toMs: number;
}

function foldMidi(m: number): number {
  while (m >= 72) m -= 12;
  while (m < 48) m += 12;
  return m;
}

/** Sings `voice` from fromMs to toMs (song time) into channel c, starting at the current position. */
function sing(rec: Record_, c: number, voice: VoiceChart, ex: Excerpt, opts: { shift?: number; delayMs?: number } = {}): void {
  const base = rec.pos;
  for (const l of voice.lines) {
    for (const n of l.notes) {
      if (n.kind === "freestyle" || n.start_ms === null || n.end_ms === null) continue;
      if (n.start_ms < ex.fromMs || n.start_ms >= ex.toMs) continue;
      const startS = base + (n.start_ms - ex.fromMs + (opts.delayMs ?? 0)) / 1000;
      rec.tone(c, startS, Math.min(n.end_ms, ex.toMs) / 1000 - n.start_ms / 1000, foldMidi(n.midi) + (opts.shift ?? 0));
    }
  }
}
type Record_ = Recording;

/** Like sing(), with the voice-like tone. */
function singVoice(rec: Recording, c: number, voice: VoiceChart, ex: Excerpt): void {
  const base = rec.pos;
  for (const l of voice.lines) {
    for (const n of l.notes) {
      if (n.kind === "freestyle" || n.start_ms === null || n.end_ms === null) continue;
      if (n.start_ms < ex.fromMs || n.start_ms >= ex.toMs) continue;
      rec.voice(c, base + (n.start_ms - ex.fromMs) / 1000, Math.min(n.end_ms, ex.toMs) / 1000 - n.start_ms / 1000, foldMidi(n.midi));
    }
  }
}

/** Calibration tones (the game's own schedule) into channel c, delayed by delayMs. */
function calibrationTones(rec: Recording, c: number, delayMs: number): void {
  const sr = SR;
  for (const b of BURSTS) {
    const a = Math.round((rec.pos + (b.startMs + delayMs) / 1000) * sr);
    const n = Math.round((b.durMs / 1000) * sr);
    for (let i = 0; i < n; i++) rec.ch[c][a + i] += 0.6 * burstSample(b, i / sr);
  }
}

/** Beats of `voice` the excerpt can score (beats that start and end inside it). */
function beatsIn(voice: VoiceChart, ex: Excerpt): number {
  let beats = 0;
  for (const l of voice.lines)
    for (const n of l.notes) {
      if (n.kind === "freestyle" || n.start_ms === null || n.end_ms === null || n.duration <= 0) continue;
      const per = (n.end_ms - n.start_ms) / n.duration;
      for (let k = 0; k < n.duration; k++) {
        const a = n.start_ms + k * per;
        if (a >= ex.fromMs && a + per <= ex.toMs) beats++;
      }
    }
  return beats;
}

// ---------------------------------------------------------------------------- page side

/** Helpers evaluated in the game page (plain JS). */
const PAGE_HELPERS = `
window.__e2e = (() => {
  const MARK = ${MARK_MIDI};
  const PERIOD = ${MARK_PERIOD_S};
  function groups(frames, since) {
    const fs = frames.filter((f) => f.refCtx >= since).sort((a, b) => a.refCtx - b.refCtx);
    const runs = [];
    let run = null;
    for (const f of fs) {
      const on = f.midi !== null && Math.abs(f.midi - MARK) < 0.5;
      if (on && run && f.refCtx - run.z < 0.04) { run.z = f.refCtx; run.n++; }
      else if (on) { if (run) runs.push(run); run = { a: f.refCtx, z: f.refCtx, n: 1 }; }
      else if (run && f.refCtx - run.z > 0.04) { runs.push(run); run = null; }
    }
    if (run) runs.push(run);
    const out = [];
    let g = null;
    for (const r of runs.filter((r) => r.z - r.a > 0.12)) {
      if (g && r.a - g[g.length - 1].a < PERIOD * 1.4) g.push(r);
      else { g = [r]; out.push(g); }
    }
    return out;
  }
  /**
   * Finds marker \`id\` (id tones) in the mic's frames after \`since\`. With \`tolerate\`, a group
   * with one tone missing counts too (only safe when no other marker can follow \`since\`).
   * \`minLeadS\`: the content must start at least this long from now (null: any).
   * Errors say whether the marker came too late to align to or was not found at all.
   */
  async function waitMarker(key, id, since, timeoutMs, contentOffsetS = 0, tolerate = false, minLeadS = 0.3) {
    const m = window.ugMics();
    const end = performance.now() + timeoutMs;
    let late = null;
    let seen = [];
    while (performance.now() < end) {
      const frames = m.recent(key);
      const last = frames.length ? Math.max(...frames.slice(-50).map((f) => f.refCtx)) : 0;
      const gs = groups(frames, since);
      seen = gs.map((g) => g.length);
      const done = gs.filter((g) => last - g[g.length - 1].z >= 0.8); // others may still grow
      const pick = done.find((g) => g.length === id) ?? (tolerate && id > 2 ? done.find((g) => g.length === id - 1) : undefined);
      if (pick) {
        const g = pick;
        // Tone index from its start time (a missing tone in the middle leaves a gap).
        const ks = g.map((r) => Math.round((r.a - g[0].a) / PERIOD));
        const centres = g.map((r, i) => (r.a + r.z) / 2 - ks[i] * PERIOD);
        const R = centres.reduce((a, b) => a + b, 0) / centres.length;
        const res = { R, tones: g.length, spreadMs: (Math.max(...centres) - Math.min(...centres)) * 1000, toneMs: g.map((r) => Math.round((r.z - r.a) * 1000)) };
        const leadS = R + contentOffsetS - m.ctx.currentTime;
        if (minLeadS === null || leadS >= minLeadS) return res;
        late = { leadS: +leadS.toFixed(2), tones: g.length };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (late) throw new Error("marker " + id + " on " + key + " came too late to align to (content " + (-late.leadS) + " s ago, " + late.tones + " tones; groups seen: " + JSON.stringify(seen) + ")");
    // What the mic delivered, to tell a silent or closed mic from a marker that passed unseen.
    const fr = m.recent(key);
    const info = m.list().find((x) => x.key === key);
    throw new Error("marker " + id + " not found on " + key + " (tone groups seen since the start: " + JSON.stringify(seen) + "; mic " + (info ? (info.connected ? "open" : "closed: " + info.detail) : "not listed") +
      ", " + fr.length + " recent frames " + (fr.length ? fr[0].refCtx.toFixed(2) + ".." + fr[fr.length - 1].refCtx.toFixed(2) : "") + ", since " + since.toFixed(2) + ", now " + m.ctx.currentTime.toFixed(2) + ")");
  }
  /** Arrival age of frames: audible context time at arrival minus the frame's reference time. */
  function measureAges(key, engine, into, onsets) {
    const m = window.ugMics();
    let prev = null;
    return m.subscribe(key, (frames) => {
      if (!frames.length || into.length > 20000) return;
      const now = engine.audibleCtxAtPerf(performance.now());
      into.push((now - frames[frames.length - 1].refCtx) * 1000);
      // Where each sung tone starts in song time (a new pitch after silence or another pitch).
      for (const f of frames) {
        const midi = f.midi === null ? null : Math.round(f.midi);
        if (midi !== null && midi !== prev && onsets.length < 5000) {
          const ms = engine.songMsAtCtx(f.refCtx);
          if (ms !== null) onsets.push([Math.round(ms), midi]);
        }
        prev = midi;
      }
    });
  }
  function startSing(o) {
    const m = window.ugMics();
    const since = o.since ?? m.ctx.currentTime - 30;
    const run = { ages: [], onsets: [], error: null };
    window.__run = run;
    // Listen for the marker from now on, while the song loads (not only once it is loaded).
    const found = o.part ? waitMarker(o.key, o.part.id, since, o.timeoutMs, o.part.contentOffsetS, !!o.tolerate, null) : null;
    found?.catch(() => {});
    const screen = window.ugApp.sing(o.songId, {
      fromMs: o.fromMs,
      toMs: o.toMs,
      tracks: o.tracks,
      startAt: o.part ? async (s) => {
        let mk = await found;
        if (mk.R + o.part.contentOffsetS < m.ctx.currentTime + 0.3) {
          // Heard, but the song took too long to load: say so (a different failure than not hearing it).
          run.error = "marker " + o.part.id + " came too late to align to: the content started " + (m.ctx.currentTime - mk.R - o.part.contentOffsetS).toFixed(2) + " s before the song was ready";
          throw new Error(run.error);
        }
        run.marker = mk;
        run.atCtx = mk.R + o.part.contentOffsetS;
        run.leadS = run.atCtx - m.ctx.currentTime;
        run.unsub = measureAges(o.key, s.engine, run.ages, run.onsets);
        return run.atCtx;
      } : undefined,
    });
    return true;
  }
  async function calibrate(o) {
    const m = window.ugMics();
    const since = m.ctx.currentTime - 30;
    const app = window.ugApp;
    const screen = app.current && app.current.calibrate ? app.current : app.micSetup(() => app.show(app.select));
    const mk = await waitMarker(o.key, o.part.id, since, o.timeoutMs, o.part.contentOffsetS);
    const at = mk.R + o.part.contentOffsetS;
    const leadS = at - m.ctx.currentTime;
    const results = await screen.calibrate(at);
    return { leadS, marker: mk, results: results.map((r) => ({ key: r.key, ok: r.ok, offsetMs: r.offsetMs, spreadMs: r.spreadMs, heard: r.heard, reason: r.reason })) };
  }
  async function result() {
    const s = window.ugApp.current;
    await s.saved;
    window.__run?.unsub?.();
    const r = s.result;
    return {
      completed: r.completed, practice: r.practice, finishedEarly: r.finishedEarly,
      players: r.players.map((p) => ({ name: p.name, difficulty: p.difficulty, voice: p.voice, summary: p.summary,
        lines: p.lines.map((l) => l.line), lineCount: p.lineCount })),
      ranks: [...document.querySelectorAll(".result-rank")].map((e) => e.textContent),
      note: document.querySelector(".results-note")?.textContent ?? null,
      board: document.querySelectorAll(".board-row").length,
    };
  }
  /**
   * Sung-note display vs. the cursor, every painted frame: for each scored player, while a
   * note has been sounding for 300 ms, the gap (ms) between the cursor and the leading edge
   * of the drawn bars, and per note the rows (lane pitches) drawn and how often the tip's
   * row changed. "old" = the scorer's decided + provisional segments (drawn before),
   * "new" = player.display (drawn now).
   */
  function watchDisplay() {
    const st = { run: true, players: {} };
    window.__dw = st;
    const tip = (segs, note, t) => {
      let end = -Infinity, row = null;
      for (const g of segs) if (g.endMs > note.startMs && g.startMs <= t && g.startMs < note.endMs && g.endMs > end) { end = g.endMs; row = g.lanePitch; }
      return { gap: end === -Infinity ? t - note.startMs : Math.max(0, t - end), row };
    };
    const sample = (now) => {
      const s = window.ugApp.current;
      if (!s || s.state !== 'playing' || !s.timeline) return;
      const t = s.display.songTimeMs(now + s.displayLeadMs);
      s.players.forEach((p, i) => {
        if (!s.scoring[i]) return;
        const P = st.players[i] ??= { name: p.name, old: [], new: [], notes: [], cur: null };
        const tr = s.timeline.tracks[p.track];
        let note = null;
        for (const l of tr.lines) { if (l.startMs > t) break; for (const n of l.notes) if (n.startMs <= t && t < n.endMs) note = n; }
        if (P.cur && P.cur.note !== note) { P.notes.push(P.cur); P.cur = null; }
        if (!note || note.kind === 'freestyle' || t - note.startMs < 300 || note.endMs - t < 30) return;
        P.cur ??= { note, oldRows: new Set(), newRows: new Set(), oldFlips: 0, newFlips: 0, oldTip: null, newTip: null };
        const o = tip([...p.sung, ...p.provisional], note, t);
        const w = tip(p.display, note, t);
        P.old.push(o.gap); P.new.push(w.gap);
        const c = P.cur;
        for (const g of [...p.sung, ...p.provisional]) if (g.startMs < note.endMs && g.endMs > note.startMs) { c.oldRows.add(Math.round(g.lanePitch * 100) / 100); c.oldOnset = Math.min(c.oldOnset ?? 1e9, g.startMs - note.startMs); }
        for (const g of p.display) if (g.startMs < note.endMs && g.endMs > note.startMs) { c.newRows.add(Math.round(g.lanePitch * 100) / 100); c.newOnset = Math.min(c.newOnset ?? 1e9, g.startMs - note.startMs); }
        if (o.row !== null) { if (c.oldTip !== null && o.row !== c.oldTip) c.oldFlips++; c.oldTip = o.row; }
        if (w.row !== null) { if (c.newTip !== null && w.row !== c.newTip) c.newFlips++; c.newTip = w.row; }
      });
    };
    const f = (now) => { if (!st.run) return; requestAnimationFrame(f); setTimeout(() => sample(now), 0); };
    requestAnimationFrame(f);
    return true;
  }
  function displayStats() {
    const st = window.__dw;
    if (!st) return null;
    st.run = false;
    const q = (a, p) => { const b = [...a].sort((x, y) => x - y); return b.length ? Math.round(b[Math.min(b.length - 1, Math.floor(p * b.length))]) : null; };
    return Object.values(st.players).map((P) => {
      const notes = P.cur ? [...P.notes, P.cur] : P.notes;
      const avg = (f) => notes.length ? +(notes.reduce((a, n) => a + f(n), 0) / notes.length).toFixed(2) : null;
      return { name: P.name, frames: P.old.length, notes: notes.length,
        old: { p50: q(P.old, 0.5), p95: q(P.old, 0.95), rowsPerNote: avg((n) => n.oldRows.size), tipFlipsPerNote: avg((n) => n.oldFlips), onsetP50: q(notes.map((n) => n.oldOnset ?? 1e9), 0.5) },
        new: { p50: q(P.new, 0.5), p95: q(P.new, 0.95), rowsPerNote: avg((n) => n.newRows.size), tipFlipsPerNote: avg((n) => n.newFlips), onsetP50: q(notes.map((n) => n.newOnset ?? 1e9), 0.5) } };
    });
  }
  /**
   * The playhead's pitch dots, every painted frame (renderer.dots, sing/pitch-dot.ts): per
   * scored player, whether the dot stands where its own geometry says (on the playhead, at
   * its lane position, inside the lane), and while a pitched note has sounded for 300 ms
   * (frames reach the game up to ~200 ms late in this setup) whether it is shown, folded to
   * that note, and drawn on the note's tube.
   */
  function watchDots() {
    const st = { run: true, players: {} };
    window.__dots = st;
    const pitched = (n) => n.kind === 'normal' || n.kind === 'golden';
    const sample = () => {
      const s = window.ugApp.current;
      if (!s || s.state !== 'playing' || !s.renderer || !s.timeline) return;
      const r = s.renderer;
      const t = r.lastT;
      s.players.forEach((p, i) => {
        if (!p.livePitch) return;
        const P = st.players[i] ??= { name: p.name, frames: 0, inNote: 0, shown: 0, onTube: 0, refOk: 0, geomN: 0, geomBad: 0, firstBad: null, maxR: 0, laneH: 0 };
        const tr = s.timeline.tracks[p.track];
        let idx = 0;
        while (idx < tr.lines.length - 1 && t >= tr.lines[idx].switchMs) idx++;
        const line = tr.lines[idx];
        const L = r.lanes[i];
        const a = L.notes;
        const d = r.dots[i];
        P.frames++;
        if (d.alpha > 0) {
          P.geomN++;
          const span = Math.max(1, line.endMs - line.startMs);
          const cx = Math.min(a.x + a.w, Math.max(a.x, a.x + ((t - line.startMs) / span) * a.w));
          const semi = a.h / 16;
          const y = a.y + a.h - (d.lane - line.low + 0.5) * semi;
          const ok = Math.abs(d.x - cx) < 0.75 && Math.abs(d.y - y) < 0.75 && d.y >= a.y - 0.61 * semi && d.y <= a.y + a.h + 0.61 * semi &&
            d.y - d.r >= L.rect.y && d.y + d.r <= L.rect.y + L.rect.h && d.x - d.r >= L.rect.x && d.x + d.r <= L.rect.x + L.rect.w;
          P.maxR = Math.max(P.maxR, d.r);
          P.laneH = L.rect.h;
          if (!ok) { P.geomBad++; P.firstBad ??= { t, d: { ...d }, cx, y, rect: L.rect, area: a }; }
        }
        let note = null;
        for (const n of line.notes) if (n.startMs <= t && t < n.endMs) note = n;
        if (!note || !pitched(note) || t - note.startMs < 300 || note.endMs - t < 60) return;
        P.inNote++;
        if (d.alpha <= 0) return;
        P.shown++;
        if (d.refStartMs === note.startMs) P.refOk++;
        // The tube is 1.2 semitones high (± 0.6 around the note's lane pitch).
        if (Math.abs(d.lane - note.lanePitch) <= 0.6) P.onTube++;
      });
    };
    const f = (now) => { if (!st.run) return; requestAnimationFrame(f); setTimeout(() => sample(now), 0); };
    requestAnimationFrame(f);
    return true;
  }
  function dotStats() {
    const st = window.__dots;
    if (!st) return null;
    st.run = false;
    return Object.values(st.players).map((P) => ({ ...P, shownShare: P.inNote ? +(P.shown / P.inNote).toFixed(3) : null,
      onTubeShare: P.shown ? +(P.onTube / P.shown).toFixed(3) : null, refShare: P.shown ? +(P.refOk / P.shown).toFixed(3) : null }));
  }
  /** The lane geckos' poses (renderer.poses, sing/streak.ts), every painted frame while playing. */
  function watchPoses() {
    const st = { run: true, players: {} };
    window.__poses = st;
    const f = () => {
      if (!st.run) return;
      requestAnimationFrame(f);
      const s = window.ugApp.current;
      if (!s || s.state !== 'playing' || !s.renderer) return;
      s.players.forEach((p, i) => {
        const P = st.players[i] ??= { name: p.name, frames: 0, poses: {}, maxRun: 0 };
        P.frames++;
        const pose = s.renderer.poses[i];
        P.poses[pose] = (P.poses[pose] ?? 0) + 1;
        P.maxRun = Math.max(P.maxRun, p.run);
      });
    };
    requestAnimationFrame(f);
    return true;
  }
  function poseStats() {
    const st = window.__poses;
    if (!st) return null;
    st.run = false;
    return Object.values(st.players);
  }
  return { waitMarker, startSing, calibrate, result, watchDisplay, displayStats, watchDots, dotStats, watchPoses, poseStats };
})();
true`;

// The screen's own class (screens may carry state classes too, e.g. "select has-queue").
const screenName = `[...(document.querySelector('#app > .screen')?.classList ?? [])].find((c) => c !== 'screen' && c !== 'entering')`;

/** The results cards' gecko poses, in player order. */
const resultPoses = `[...document.querySelectorAll('.result-stage')].map((e) => [...e.classList].find((c) => c.startsWith('pose-')).slice(5))`;

async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(shots, `${name}.png`);
  await page.screenshot({ path: file });
  info(`screenshot ${file}`);
}

interface PlayerOut {
  name: string;
  difficulty: string;
  voice: number | null;
  summary: {
    score: { notes: number; golden: number; line_bonus: number; total: number };
    hit_beats: number;
    decided_beats: number;
    total_beats: number;
    perfect_lines: number;
    lines_completed: number;
    frames: { accepted: number; too_late: number; invalid: number; duplicates: number };
  } | null;
  lines: number[];
  lineCount: number;
}
interface ResultOut {
  /** Median start of the sung tones vs their notes (ms), early and late in the run (alignedRun with `voice`). */
  toneDrift?: { early: number; late: number; notes: number };
  completed: boolean;
  practice: boolean;
  finishedEarly: boolean;
  players: PlayerOut[];
  ranks: string[];
  note: string | null;
  board: number;
}

/** [note start ms, sung start − note start ms] for notes whose tone start was found (±400 ms, same pitch). */
function toneOffsets(onsets: [number, number][], voice: VoiceChart, ex: Excerpt, delayMs: number): [number, number][] {
  const out: [number, number][] = [];
  for (const l of voice.lines)
    for (const n of l.notes) {
      if (n.kind === "freestyle" || n.start_ms === null || n.start_ms < ex.fromMs || n.start_ms >= ex.toMs) continue;
      const want = n.start_ms + delayMs;
      let best: number | null = null;
      for (const [ms, midi] of onsets) {
        if (midi !== foldMidi(n.midi) || Math.abs(ms - want) > 400) continue;
        if (best === null || Math.abs(ms - want) < Math.abs(best - want)) best = ms;
      }
      if (best !== null) out.push([n.start_ms, best - want]);
    }
  return out;
}

function stats(xs: number[]): string {
  if (!xs.length) return "no data";
  const s = [...xs].sort((a, b) => a - b);
  const p = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(1);
  return `n=${s.length} min ${s[0].toFixed(1)} p50 ${p(0.5)} p95 ${p(0.95)} max ${s[s.length - 1].toFixed(1)} ms`;
}

function describe(p: PlayerOut, beats?: number): string {
  const s = p.summary;
  if (!s) return `${p.name}: no mic`;
  const hit = beats ? ` hit ${s.hit_beats}/${beats} excerpt beats (${((100 * s.hit_beats) / beats).toFixed(1)} %)` : ` hit ${s.hit_beats}/${s.total_beats} beats`;
  return `${p.name} [${p.difficulty}]: ${s.score.total} (notes ${s.score.notes}, golden ${s.score.golden}, line bonus ${s.score.line_bonus});${hit}; perfect lines ${s.perfect_lines}; frames ok ${s.frames.accepted} late ${s.frames.too_late}`;
}

/** Sets the singers, and mics' latency offsets. */
async function setPlayers(page: Page, players: TestSinger[], offsets: Record<string, number> = {}): Promise<void> {
  await setSingers(page, players);
  await page.evaluate((offsets) => {
    const w = window as unknown as { ugSettings: { updateMic(k: string, l: string, p: object): void } };
    for (const [k, v] of Object.entries(offsets)) w.ugSettings.updateMic(k, k, { offsetMs: v });
  }, offsets);
}

interface SongRef {
  id: string;
  artist: string;
  title: string;
}

async function findSong(page: Page, q: string): Promise<SongRef> {
  const r = (await waitFor<{ id: string; artist: string; title: string }>(
    page,
    `fetch('/api/v1/songs?q=${encodeURIComponent(q)}&limit=1').then(r => r.json()).then(j => j.items?.[0] && j.items[0].playable ? j.items[0] : null)`,
    90_000,
  ))!;
  if (!r) throw new Error(`song "${q}" not found/playable`);
  return { id: r.id, artist: r.artist, title: r.title };
}

async function highscoreCount(page: Page, s: SongRef): Promise<number> {
  return (await page.evaluate(
    (s) => fetch(`/api/v1/highscores?${new URLSearchParams({ song_id: s.id, artist: s.artist, title: s.title, limit: "100" })}`).then((r) => r.json()).then((j: { items: unknown[] }) => j.items.length),
    s,
  )) as number;
}

/** Runs one aligned song part; returns the results. */
async function alignedRun(
  page: Page,
  o: {
    songId: string;
    key: string;
    part: Part;
    ex: Excerpt;
    label: string;
    shotAtS?: number;
    shotName?: string;
    during?: (page: Page) => Promise<void>;
    since?: number;
    tolerate?: boolean;
    /** The voice sung on `key` (with `delayMs`): reports where its tones start vs the notes. */
    voice?: VoiceChart;
    delayMs?: number;
  },
): Promise<ResultOut | null> {
  await page.evaluate((o) => (window as unknown as { __e2e: { startSing(o: unknown): boolean } }).__e2e.startSing(o), {
    songId: o.songId,
    fromMs: o.ex.fromMs,
    toMs: o.ex.toMs,
    key: o.key,
    part: o.part,
    timeoutMs: 180_000,
    since: o.since,
    tolerate: o.tolerate,
  });
  const playing = await waitFor<string>(page, "(window.ugApp.current?.state === 'playing' || window.ugApp.current?.state === 'error') && window.ugApp.current.state", 200_000);
  if (playing !== "playing") {
    const err = await page.evaluate("window.__run?.error ?? document.querySelector('.sing-error')?.textContent ?? null");
    check(false, `${o.label}: starts aligned to the recording`, { state: playing, err });
    await page.keyboard.press("Escape");
    return null;
  }
  const run = (await page.evaluate("({ leadS: window.__run.leadS, marker: window.__run.marker })")) as { leadS: number; marker: { spreadMs: number; toneMs: number[] } };
  check(run.leadS > 0.05, `${o.label}: marker found in time to align playback`, { leadS: +run.leadS.toFixed(3), markerSpreadMs: +run.marker.spreadMs.toFixed(1), markerToneMs: run.marker.toneMs });
  if (run.marker.toneMs.length !== o.part.id) info(`${o.label}: marker ${o.part.id} heard with one tone missing (tolerated)`);
  const t0 = Date.now();
  if (o.shotAtS !== undefined) {
    await sleep(Math.max(0, o.shotAtS * 1000 + run.leadS * 1000));
    await shot(page, o.shotName!);
  }
  if (o.during) await o.during(page);
  const resultsShown = await waitFor(page, `${screenName} === 'results'`, o.ex.toMs - o.ex.fromMs + 30_000);
  check(!!resultsShown, `${o.label}: results after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const res = (await page.evaluate("window.__e2e.result()")) as ResultOut;
  const ages = (await page.evaluate("window.__run.ages")) as number[];
  info(`${o.label}: frame age at arrival (audible ctx time − frame reference time): ${stats(ages)}`);
  if (o.voice) {
    // How far the sung tones' starts lie from their notes' starts, early in the run and late:
    // a drift means the recording reached the game slower or faster than real time.
    const onsets = (await page.evaluate("window.__run.onsets")) as [number, number][];
    const offs = toneOffsets(onsets, o.voice, o.ex, o.delayMs ?? 0);
    const third = Math.max(1, Math.floor(offs.length / 3));
    const med = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : NaN);
    const early = Math.round(med(offs.slice(0, third).map((x) => x[1])));
    const late = Math.round(med(offs.slice(-third).map((x) => x[1])));
    info(`${o.label}: sung tone starts vs note starts (ms, median): first third ${early}, last third ${late} (${offs.length} notes matched)`);
    res.toneDrift = { early, late, notes: offs.length };
  }
  return res;
}

async function backToSelect(page: Page): Promise<void> {
  await page.keyboard.press("Enter");
  await waitOrFail(page, `${screenName} === 'select'`, "song select", 10_000);
}

// ---------------------------------------------------------------------------- main

async function main(): Promise<void> {
  initSync({ module: readFileSync(path.join(ROOT, "web/game-wasm/pkg/game_bg.wasm")) });
  const song = GameSong.parse(readFileSync(path.join(lib.dir, SONG_TXT)));
  const voice = song.voice(song.voiceNumbers[0]);
  const range = song.info().notes_range!;
  const full: Excerpt = { fromMs: Math.round(range.start_ms - 2000), toMs: Math.round(range.end_ms + 800) };
  const short: Excerpt = { fromMs: full.fromMs, toMs: full.fromMs + 32_000 };
  const shortBeats = beatsIn(voice, short);
  info(`song: ${SONG_TXT}: singing ${(full.fromMs / 1000).toFixed(1)}–${(full.toMs / 1000).toFixed(1)} s; excerpt ${short.fromMs}–${short.toMs} ms (${shortBeats} beats)`);
  const lenS = (ex: Excerpt) => (ex.toMs - ex.fromMs) / 1000;
  const work = mkdtempSync(path.join(tmpdir(), "ug-sing-e2e-"));
  const dataDir = path.join(work, "data");
  seedPlayer(dataDir);
  const fixtureDir = path.join(work, "fixtures");
  if (FIXTURES) {
    mkdirSync(fixtureDir);
    // Long intro: the first 10 s of singing removed (first note ~18 s in).
    fixtureCopy(fixtureDir, "Pixel Harbour - Night Bus to Nowhere", "longintrotest", (s) => [0, s.info().notes_range!.start_ms + 10_000]);
    // Long outro: the last 25 s of singing removed.
    fixtureCopy(fixtureDir, "Pixel Harbour - Night Bus to Nowhere", "longoutrotest", (s) => [s.info().notes_range!.end_ms - 25_000, Infinity]);
    // Duet with a break: 15 s of both voices removed mid-song.
    fixtureCopy(fixtureDir, "Momo & Pip - Hello Again, Hello", "duetbreaktest", () => [28_000, 43_000]);
  }
  // Pitch dot in the intro: a hum 3 semitones from the intro fixture's first pitched note, an
  // octave away from where that is sung (folding), on the side with room in the first line's lane.
  let humMidi: number | null = null;
  if (FIXTURES) {
    const dir = path.join(fixtureDir, "Pixel Harbour - Night Bus to Nowhere (longintrotest)");
    const fx = GameSong.parse(readFileSync(path.join(dir, readdirSync(dir).find((f) => /\.txt$/i.test(f))!)));
    const first = fx.voice(fx.voiceNumbers[0]).lines.find((l) => l.notes.some((n) => n.kind === "normal" || n.kind === "golden"))!;
    const pitches = first.notes.map((n) => n.midi);
    const n0 = first.notes.find((n) => n.kind === "normal" || n.kind === "golden")!;
    const up = n0.midi <= (Math.min(...pitches) + Math.max(...pitches)) / 2;
    const target = foldMidi(n0.midi + (up ? 3 : -3));
    humMidi = target >= 60 ? target - 12 : target + 12;
    info(`pitch dot intro: first note MIDI ${n0.midi}, humming ${humMidi.toFixed(0)} (${up ? "+" : "-"}3 semitones, another octave)`);
  }

  // Local recording: L and R are two mics of one stereo device.
  const local = new Recording(30 + 4 * 12 + 12 + lenS(full) + 3 * lenS(short) + CALIBRATION_MS / 1000 + 20 + (humMidi !== null ? 50 : 0), 2);
  local.pos = 35; // app start, library scan
  const parts: Record<string, Part> = {};
  const addPart = (rec: Recording, name: string, id: number, fill: () => void, lengthS: number, tailS: number) => {
    const m = rec.marker(id);
    parts[name] = { id, contentOffsetS: rec.pos - m };
    fill();
    rec.pos += lengthS + tailS;
  };
  // --display: only the sung-note display measurements (voice-like and sine singers).
  const displayOnly = flag("display");
  if (displayOnly) {
    addPart(local, "DV", 1, () => { singVoice(local, 0, voice, short); sing(local, 1, voice, short); }, lenS(short), 5);
  } else {
    addPart(local, "A", 1, () => { sing(local, 0, voice, full); sing(local, 1, voice, full, { shift: 1 }); }, lenS(full), 10);
    addPart(local, "B", 2, () => { sing(local, 0, voice, short); sing(local, 1, voice, short, { delayMs: 300 }); }, lenS(short), 10);
    addPart(local, "CAL", 3, () => { calibrationTones(local, 0, 0); calibrationTones(local, 1, 300); }, CALIBRATION_MS / 1000, 6);
    // A long tail: returning to song select and loading the song for C takes a while
    // (worse on a loaded machine); marker 5 must still lie ahead when listening starts.
    addPart(local, "HUM", 4, () => local.tone(1, local.pos, 4, 67, 0.3), 4, 18);
    addPart(local, "C", 5, () => { sing(local, 0, voice, short); sing(local, 1, voice, short, { delayMs: 300 }); }, lenS(short), humMidi !== null ? 15 : 5);
    // Pitch dot in the intro (pitchDotIntroTest): hum 0–6 s, silence, hum 8.5–15 s.
    if (humMidi !== null) addPart(local, "DOT", 6, () => { local.tone(0, local.pos, 6, humMidi!, 0.3); local.tone(0, local.pos + 8.5, 6.5, humMidi!, 0.3); }, 15, 5);
  }
  const localWav = path.join(work, "local.wav");
  local.writeWav(localWav);
  info(`local recording ${localWav}: ${local.seconds.toFixed(0)} s, content ends at ${local.pos.toFixed(0)} s`);

  // Phone recording (mono).
  const phone = new Recording(10 + 5 * 12 + lenS(full) + 3 * lenS(short) + CALIBRATION_MS / 1000 + 20, 1);
  phone.pos = 6;
  if (displayOnly) {
    addPart(phone, "PDV", 1, () => singVoice(phone, 0, voice, short), lenS(short), 8);
    addPart(phone, "PDS", 2, () => sing(phone, 0, voice, short), lenS(short), 5);
  } else {
    addPart(phone, "PA", 1, () => sing(phone, 0, voice, full), lenS(full), 10);
    addPart(phone, "PB", 2, () => sing(phone, 0, voice, short, { shift: 1 }), lenS(short), 10);
    addPart(phone, "PC", 3, () => sing(phone, 0, voice, short, { delayMs: 300 }), lenS(short), 10);
    addPart(phone, "PCAL", 4, () => calibrationTones(phone, 0, 300), CALIBRATION_MS / 1000, 6);
    addPart(phone, "PD", 5, () => sing(phone, 0, voice, short, { delayMs: 300 }), lenS(short), 5);
  }
  const phoneWav = path.join(work, "phone.wav");
  phone.writeWav(phoneWav);

  let app: ElectronApplication | null = null;
  try {
    app = await electron.launch({
      executablePath: require("electron") as unknown as string,
      args: [
        SHELL_DIR,
        "--automation",
        "--library",
        lib.dir,
        ...(FIXTURES ? ["--library", fixtureDir] : []),
        "--data-dir",
        dataDir,
        "--inactive",
        `--window-size=${size}`,
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${localWav}`,
        "--mute-audio",
      ],
      cwd: SHELL_DIR,
      timeout: 60_000,
    });
    // Errors before the hooks exist (start-up) would otherwise go unseen.
    app.on("window", (p) => p.on("pageerror", (e) => info(`[start-up exception] ${p.url()}: ${e.message}`)));
    const page = await gameWindow(app);
    page.on("console", (m) => {
      if (m.type() === "error") info(`[page error] ${m.text()}`);
    });
    page.on("pageerror", (e) => check(false, `[page exception] ${e.message}`));
    await waitOrFail(page, "!!(window.ugApp && window.ugMics)", "the game UI", 30_000);
    await page.evaluate(PAGE_HELPERS);
    // Let the game open its own mic first (player 1's default input, at start-up) before
    // opening the other inputs: Chromium's fake capture devices all read the one WAV and
    // are not independent; opened together, they share it (the default input then misses
    // part of the singing and the others hear it), opened after it, the others stay silent.
    await waitOrFail(page, "(() => { const l = window.ugMics().local; const f = window.ugMics().recent('local:Fake Default Audio Input#L'); return l.opening.size === 0 && f.length > 0 && f[f.length - 1].refCtx - f[0].refCtx > 1; })()", "the game's default mic to deliver frames", 30_000);
    // Start the audio output now, inaudibly. Measured: when the session's first sound was
    // song A itself, the context clock fell 140–260 ms behind the wall clock as playback
    // began, while the fake capture kept running; marker A had been heard before that step,
    // so all of A's singing landed that much early and A scored ~5400–7600 instead of
    // ~10000 (4 runs of 4). Harmless with real singing (music and voice are both timed after
    // the step), so a test artefact. With this tone first, the step no longer happens at A.
    const clockStepMs = (await page.evaluate(async () => {
      const ctx = (window as unknown as { ugMics(): { ctx: AudioContext } }).ugMics().ctx;
      const offset = () => {
        const t = ctx.getOutputTimestamp();
        return (t.performanceTime ?? 0) - (t.contextTime ?? 0) * 1000;
      };
      const before = offset();
      const osc = new OscillatorNode(ctx, { frequency: 440 });
      osc.connect(new GainNode(ctx, { gain: 0.001 })).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.3);
      await new Promise((r) => setTimeout(r, 1500));
      return offset() - before;
    })) as number;
    info(`audio output started: the context clock moved ${clockStepMs.toFixed(0)} ms against the wall clock meanwhile`);
    const misty = await findSong(page, SONG_Q);
    const L = "local:Fake Default Audio Input#L";
    const R = "local:Fake Default Audio Input#R";
    const lat = await page.evaluate(
      `(async () => { const m = window.ugMics(); await m.openAll(); const l = m.local.latencies(${JSON.stringify(L)}); return { ...l, base: m.ctx.baseLatency, out: m.ctx.outputLatency, sr: m.ctx.sampleRate, mics: m.list().map(x => x.key) }; })()`,
    );
    info(`local mics and latencies reported by the browser: ${JSON.stringify(lat)}`);

    if (displayOnly) await displayTests(page, misty, parts, phoneWav, short, L, R);
    else {
    if (!flag("skip-local")) {
      // A: perfect (L) and a semitone too high (R), four players.
      await setPlayers(page, [
        ["Perfect", L, "hard"],
        ["Sharp Hard", R, "hard"],
        ["Sharp Medium", R, "medium"],
        ["Sharp Easy", R, "easy"],
      ]);
      const a = await alignedRun(page, {
        songId: misty.id,
        key: L,
        part: parts.A,
        ex: full,
        label: "local A (full song)",
        voice,
        shotAtS: 28,
        shotName: "sing-4-players",
        // Song overview: finished lines take each player's grade (stripes in lane order).
        during: async (page) => {
          await page.evaluate("window.__e2e.watchDisplay()");
          // Off here: the dot sits on the tube when the note counts. The phone run has it on.
          await page.evaluate("window.ugSettings.update({ smoothPitchDot: false })");
          await page.evaluate("window.__e2e.watchDots()");
          await page.evaluate("window.__e2e.watchPoses()");
          await sleep(25_000);
          reportDisplay("local A", (await page.evaluate("window.__e2e.displayStats()")) as DisplayStat[], 40, [true, true, true, true]);
          // Perfect on Hard: on the tube; a semitone sharp: off it on Hard, on it on Medium and Easy.
          reportDots("local A (4 players)", (await page.evaluate("window.__e2e.dotStats()")) as DotStat[], [true, false, true, true]);
          const g = (await page.evaluate(`(() => { const s = window.ugApp.current; return {
            grades: s.players.map((p) => [...p.lineResults.values()].map((r) => r.perfection >= 0.9 ? 3 : r.perfection >= 0.65 ? 2 : r.perfection >= 0.35 ? 1 : 0)),
            stripes: s.renderer.overview.rows.map((r) => r.stripes.length) }; })()`)) as { grades: number[][]; stripes: number[] };
          const share = (l: number[], v: number) => l.filter((x) => x === v).length / Math.max(1, l.length);
          check(
            g.grades[0].length >= 5 && g.grades.every((l) => l.length === g.grades[0].length) && share(g.grades[0], 3) >= 0.8 && share(g.grades[1], 0) >= 0.8 &&
              share(g.grades[2], 3) >= 0.8 && share(g.grades[3], 3) >= 0.8 && JSON.stringify(g.stripes) === "[4]",
            "song overview: finished lines are graded per player (perfect vs. a semitone off on Hard)",
            g,
          );
          await shot(page, "sing-4-players-overview");
          // The lane gecko on a run: the perfect singer belts it out, the sharp one on Hard never.
          if (await waitFor(page, "window.ugApp.current?.renderer?.poses[0] === 'streak'", 5000)) await shot(page, "sing-4-players-streak");
        },
      });
      // Poses were sampled from the screenshot on to the end of the song.
      const poses = (await page.evaluate("window.__e2e.poseStats()")) as { name: string; frames: number; poses: Record<string, number>; maxRun: number }[] | null;
      info(`local A gecko poses (frames per pose, longest run): ${JSON.stringify(poses)}`);
      check(
        !!poses && (poses[0]?.poses.streak ?? 0) > 0 && poses[0].maxRun >= 4 && !poses[1]?.poses.streak && (poses[1]?.maxRun ?? 1) === 0,
        "sing: a perfect singer's gecko reaches the streak pose, a semitone sharp one on Hard never does",
        poses?.map((p) => ({ name: p.name, streak: p.poses.streak ?? 0, singing: p.poses.singing ?? 0, maxRun: p.maxRun })),
      );
      if (a) {
        a.players.forEach((p) => info(describe(p)));
        const sc = a.players.map((p) => p.summary?.score.total ?? -1);
        check(sc[0] >= 9500, "local: perfect singing scores near 10000 on Hard", sc[0]);
        check(sc[1] < 1000, "local: a semitone too high fails on Hard", sc[1]);
        check(sc[2] >= 9500 && sc[3] >= 9500, "local: a semitone too high passes on Medium and Easy", [sc[2], sc[3]]);
        check(a.ranks.filter((r) => /highscore|#\d/.test(r)).length === 4, "results show highscore ranks", a.ranks);
        const aPoses = await page.evaluate(resultPoses);
        check(JSON.stringify(aPoses) === JSON.stringify(["triumph", "disappointed", "triumph", "triumph"]), "results (4 players): last place (sharp on Hard) is disappointed", aPoses);
        await sleep(600);
        await shot(page, "results-4-players");
        await backToSelect(page);
      }

      // B: perfect (L) vs 300 ms late (R), no calibration.
      await setPlayers(page, [
        ["On time", L, "hard"],
        ["Late 300", R, "hard"],
      ]);
      const b = await alignedRun(page, {
        songId: misty.id,
        key: L,
        part: parts.B,
        ex: short,
        label: "local B (300 ms late, uncalibrated)",
        shotAtS: 14,
        shotName: "sing-2-players",
        voice,
        during: async (page) => {
          await page.evaluate("window.__e2e.watchDots()");
          await sleep(14_000);
          // The late singer's dot shows each note's pitch 300 ms into the next one: not checked.
          reportDots("local B (2 players)", (await page.evaluate("window.__e2e.dotStats()")) as DotStat[], [true, null]);
        },
      });
      if (b) {
        b.players.forEach((p) => info(describe(p, shortBeats)));
        const bPoses = (await page.evaluate(resultPoses)) as string[];
        // Last place keeps the triumph pose when its title is one of the top two (Neon legend+).
        const lateScore = b.players[1]?.summary?.score.total ?? -1;
        const lateWant = lateScore >= 8510 ? "triumph" : "disappointed";
        check(bPoses[1] === lateWant && bPoses[0] !== "disappointed", `results (2 players): the late singer (last, ${lateScore}) is ${lateWant}`, bPoses);
        await sleep(600);
        await shot(page, "results-2-players");
        await backToSelect(page);
      }

      // Calibration: L on time, R 300 ms late.
      await page.evaluate(`window.ugApp.micSetup(() => window.ugApp.show(window.ugApp.select))`);
      await sleep(1500);
      await shot(page, "mic-setup");
      const cal = (await page.evaluate((o) => (window as unknown as { __e2e: { calibrate(o: unknown): Promise<unknown> } }).__e2e.calibrate(o), {
        key: L,
        part: parts.CAL,
        timeoutMs: 120_000,
      })) as { leadS: number; results: { key: string; ok: boolean; offsetMs: number; spreadMs: number; heard: number; reason: string | null }[] };
      info(`calibration (lead ${cal.leadS.toFixed(3)} s): ${JSON.stringify(cal.results)}`);
      const cl = cal.results.find((r) => r.key === L);
      const cr = cal.results.find((r) => r.key === R);
      check(!!cl?.ok && Math.abs(cl.offsetMs) <= 15, "calibration: on-time channel measures ~0 ms and is applied", cl);
      check(!!cr?.ok && Math.abs(cr.offsetMs - 300) <= 15, "calibration: 300 ms late channel measures ~300 ms and is applied", cr);
      const others = cal.results.filter((r) => r.key !== L && r.key !== R);
      check(others.every((r) => !r.ok), "calibration: silent mics are not applied", others.map((r) => r.reason));
      await sleep(300);
      await shot(page, "mic-setup-calibrated");
      await page.keyboard.press("Enter");
      // Identify: a tone on R lights up player 2's line.
      const hum = (await page.evaluate((o) => (window as unknown as { __e2e: { waitMarker(k: string, id: number, s: number, t: number, c: number): Promise<{ R: number }> } }).__e2e.waitMarker(o.key, o.id, window.ugMics().ctx.currentTime - 1, 60_000, o.c), { key: L, id: parts.HUM.id, c: parts.HUM.contentOffsetS })) as { R: number };
      const humStart = (hum.R + parts.HUM.contentOffsetS) as number;
      await waitOrFail(page, `window.ugMics().ctx.currentTime > ${humStart + 1.2}`, "the hum", 15_000);
      const glow = await page.evaluate(`[...document.querySelectorAll('.mic-line.is-player')].map(l => !!l.querySelector('.mic-live.voice'))`);
      check(JSON.stringify(glow) === JSON.stringify([false, true]), "mic setup: humming into P2's mic lights up only P2's line", glow);
      await shot(page, "mic-setup-identify");
      const saved = (await page.evaluate("fetch('/api/v1/settings').then(r => r.json()).then(s => s.mics)")) as Record<string, { offsetMs: number }>;
      check(Math.abs((saved[R]?.offsetMs ?? 0) - 300) <= 15, "calibrated offsets are saved per mic on the server", saved);
      await page.keyboard.press("Escape");
      check(!!(await waitFor(page, `${screenName} === 'select'`, 5000)), "Esc leaves the mic setup for song select");

      // C: same as B with the calibrated offsets. Only marker 5 follows the hum, so a
      // group with one tone missing is safe to accept.
      const c = await alignedRun(page, { songId: misty.id, key: L, part: parts.C, ex: short, label: "local C (300 ms late, calibrated)", since: humStart + 4, tolerate: true, voice });
      if (c && b) {
        c.players.forEach((p) => info(describe(p, shortBeats)));
        const [b0, b1] = b.players.map((p) => p.summary!.hit_beats);
        const [c0, c1] = c.players.map((p) => p.summary!.hit_beats);
        check(b0 >= shortBeats * 0.95, "local: on-time excerpt hits ≥95 % of beats", { b0, shortBeats });
        check(b1 < b0 - shortBeats * 0.1, "local: singing 300 ms late loses points", { onTime: b0, late: b1 });
        check(c1 >= shortBeats * 0.95 && c0 >= shortBeats * 0.95, "local: calibration recovers the points", { onTime: c0, lateCalibrated: c1 });
        await backToSelect(page);
      }
      if (humMidi !== null) await pitchDotIntroTest(page, INTRO_Q, L, parts.DOT, humMidi, (await page.evaluate("window.ugMics().ctx.currentTime")) as number - 1);
    }

    // D: practice. One player, unaligned (scores don't matter): skip intro, seek, finish.
    await setPlayers(page, [["Solo", L, "hard"]]);
    const introSong = await findSong(page, INTRO_Q);
    const before = await highscoreCount(page, introSong);
    await page.evaluate(`window.ugApp.sing(${JSON.stringify(introSong.id)})`);
    await waitOrFail(page, "window.ugApp.current?.state === 'playing'", "the practice song to play", 30_000);
    await sleep(800);
    const hint = await page.evaluate("document.querySelector('.sing-hint.visible')?.textContent ?? null");
    check(hint === "Enter Skip intro", "long intro offers Skip intro", hint);
    await page.keyboard.press("Enter");
    await sleep(300);
    const first = (await page.evaluate("window.ugApp.current.timeline.firstNoteMs")) as number;
    const tSkip = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
    const prac0 = await page.evaluate("window.ugApp.current.practice");
    check(Math.abs(tSkip - (first - 3000)) < 400 && prac0 === false, "skip intro lands 3 s before the first note and is not practice", { tSkip: Math.round(tSkip), first: Math.round(first), practice: prac0 });
    await sleep(4000);
    await page.keyboard.press("ArrowRight");
    await sleep(300);
    const tSeek = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
    const tag = await page.evaluate("!document.querySelector('.practice-tag').hidden");
    check(tSeek > first + 10_500 && tag === true, "→ seeks 10 s forward and marks the run as practice", { tSeek: Math.round(tSeek), tag });
    await sleep(3000);
    await shot(page, "sing-1-player-practice");
    await page.keyboard.press("ArrowLeft");
    await sleep(200);
    await page.keyboard.press("ArrowLeft");
    await sleep(5000);
    await page.keyboard.press("Escape");
    await sleep(300);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const dShown = await waitFor(page, `${screenName} === 'results'`, 10_000);
    const d = (await page.evaluate("window.__e2e.result()")) as ResultOut;
    const ds = d.players[0].summary!;
    const uniqueLines = new Set(d.players[0].lines).size === d.players[0].lines.length;
    check(!!dShown && d.practice && d.finishedEarly && d.completed, "Finish song from the pause menu shows results (practice run)", { practice: d.practice, early: d.finishedEarly });
    check(ds.decided_beats === ds.total_beats && ds.hit_beats <= ds.total_beats && uniqueLines && ds.score.total <= 10_000, "after seeking back and forth every beat is decided exactly once", {
      hit: ds.hit_beats,
      decided: ds.decided_beats,
      total: ds.total_beats,
      lines: d.players[0].lines.length,
      lineCount: d.players[0].lineCount,
      uniqueLines,
      frames: ds.frames,
    });
    check((d.note ?? "").includes("Practice") && (await highscoreCount(page, introSong)) === before, "practice run saves no highscores and says so", d.note);
    await shot(page, "results-practice");
    await backToSelect(page);

    // E: duet, parts panel, skip break mid-song, finish early (highscores saved).
    const duet = await findSong(page, DUET_Q);
    await setPlayers(page, [
      ["Timon", L, "hard"],
      ["Pumbaa", R, "medium"],
    ]);
    const duetBefore = await highscoreCount(page, duet);
    await page.evaluate(`window.ugApp.sing(${JSON.stringify(duet.id)})`);
    const parts_ = await waitFor(page, "window.ugApp.current?.state === 'parts'", 30_000);
    await sleep(500);
    await shot(page, "duet-parts");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await sleep(300); // a key press can arrive after the next evaluate
    const tracks0 = await page.evaluate("window.ugApp.current.players.map(p => p.track)");
    await page.keyboard.press("Enter");
    check(!!parts_ && JSON.stringify(tracks0) === "[0,1]", "duet: parts panel, ←/→ cycles a player's voice", tracks0);
    await waitOrFail(page, "window.ugApp.current?.state === 'playing'", "the duet to play", 30_000);
    await page.evaluate(`window.ugApp.current.engine.seek(60000)`);
    await sleep(3000);
    await shot(page, "sing-duet");
    // The longest pause of the duet (both voices silent > 10 s).
    const brk = (await page.evaluate(`(() => { const s = window.ugApp.current; const sp = s.sungSpans; for (let i = 1; i < sp.length; i++) if (sp[i][0] - sp[i-1][1] > 10000 && sp[i-1][1] > s.timeline.firstNoteMs) return [sp[i-1][1], sp[i][0]]; return null; })()`)) as [number, number] | null;
    if (brk) {
      await page.evaluate(`window.ugApp.current.engine.seek(${brk[0] + 500})`);
      await sleep(600);
      const h2 = await page.evaluate("document.querySelector('.sing-hint.visible')?.textContent ?? null");
      await page.keyboard.press("Enter");
      await sleep(300);
      const tb = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
      const pr = await page.evaluate("window.ugApp.current.practice");
      check(h2 === "Enter Skip break" && Math.abs(tb - (brk[1] - 3000)) < 400 && pr === false, "mid-song break: Enter skips to 3 s before the next note (not practice)", { hint: h2, break: brk.map(Math.round), t: Math.round(tb), practice: pr });
    } else check(false, "duet has a break > 10 s to test skipping");
    const sfx0 = await sfxCount(page);
    await page.keyboard.press("Escape");
    await sleep(300);
    await shot(page, "pause-menu");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    const menuSounds = await sfxSince(page, sfx0);
    await page.keyboard.press("Enter");
    await waitOrFail(page, `${screenName} === 'results'`, "the duet's results", 10_000);
    check(JSON.stringify(menuSounds) === '["confirm","move","move"]', "pause menu: opening it pings, moving ticks", menuSounds);
    const e = (await page.evaluate("window.__e2e.result()")) as ResultOut;
    const duetAfter = await highscoreCount(page, duet);
    check(e.finishedEarly && !e.practice && duetAfter === duetBefore + 2 && e.players.map((p) => p.voice).join() === "1,2", "Finish song: results with voices, highscores saved as usual", { early: e.finishedEarly, saved: duetAfter - duetBefore, voices: e.players.map((p) => p.voice), ranks: e.ranks });
    await sleep(400);
    await shot(page, "results-duet");
    await backToSelect(page);

    if (OUTRO_Q) await outroTest(page, OUTRO_Q, L, R);
    if (FREE_Q) await freestyleTest(page, FREE_Q, L);
    if (RAP_Q) await rapOverviewTest(page, RAP_Q, L, R);

    // Song select shows the highscores of the focused song.
    await page.keyboard.press("Escape");
    await page.keyboard.type(SONG_Q, { delay: 30 });
    // Typing from the toolbar fills the search field; ↓ selects the first match.
    await sleep(600);
    await page.keyboard.press("ArrowDown");
    await waitFor(page, `window.ugApp.select.focused()?.id === ${JSON.stringify(misty.id)}`, 5000);
    const scores = await waitFor<number>(page, "document.querySelectorAll('.detail-scores li').length", 5000);
    check((scores ?? 0) > 0, "song select detail panel lists highscores", scores);
    await shot(page, "song-select-highscores");

    if (!flag("skip-hidden")) await hiddenWindowTest(app, page, misty, L, Math.round(range.start_ms));

    if (!flag("skip-phone")) await phoneTests(page, misty, voice, parts, phoneWav, full, short, shortBeats);
    }
  } finally {
    if (app) await closeApp(app);
    if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
  }
  const failures = failureCount();
  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

/** How many interface sounds have started so far (theme/sfx.ts keeps the last 40). */
async function sfxCount(page: Page): Promise<number> {
  return (await page.evaluate("window.ugSfx.playedCount")) as number;
}

/** The interface sounds started since `sfxCount` returned `n`. */
async function sfxSince(page: Page, n: number): Promise<string[]> {
  const { all, count } = (await page.evaluate("({ all: window.ugSfx.played.slice(), count: window.ugSfx.playedCount })")) as { all: string[]; count: number };
  return count === n ? [] : all.slice(-(count - n));
}

/**
 * Skip outro, four players (two mics; scores don't matter): the hint appears 2.5 s after the
 * last note in the band above the lanes, never while paused; Enter ends the song as if it
 * had played to its end. Also: no interface sound while the song plays, the pause menu's sounds.
 */
async function outroTest(page: Page, q: string, l: string, r: string): Promise<void> {
  console.log("\n--- skip outro");
  await setPlayers(page, [
    ["Ana", l, "easy"],
    ["Ben", r, "easy"],
    ["Cyd", null, "easy"],
    ["Dot", null, "easy"],
  ]);
  const song = await findSong(page, q);
  const before = await highscoreCount(page, song);
  await page.evaluate(`window.ugApp.sing(${JSON.stringify(song.id)})`);
  await waitOrFail(page, "window.ugApp.current?.state === 'playing' && window.ugApp.current.engine.isComplete", "the outro song to play (decoded)", 30_000);
  const nowPlaying = await waitFor(page, "!!window.ugQueue?.view?.now_playing", 5000);
  const last = (await page.evaluate("window.ugApp.current.timeline.lastNoteMs")) as number;
  const end = (await page.evaluate("window.ugApp.current.endMs")) as number;
  info(`outro: last note ends ${(last / 1000).toFixed(1)} s, song ends ${(end / 1000).toFixed(1)} s`);
  await page.evaluate(`window.ugApp.current.engine.seek(${last - 4000})`);
  // Every frame: when the hint shows (song time), its text, and whether it covers a lane or lyrics.
  await page.evaluate(`(() => {
    const st = window.__outro = { firstAt: null, text: null, overlap: 0, run: true };
    const hit = (a, b, c) => a.left < c.left + b.x + b.w && a.right > c.left + b.x && a.top < c.top + b.y + b.h && a.bottom > c.top + b.y;
    const f = () => {
      if (!st.run) return;
      requestAnimationFrame(f);
      const s = window.ugApp.current;
      const el = document.querySelector('.sing-hint.visible');
      if (!s?.renderer || !el) return;
      if (st.firstAt === null) { st.firstAt = s.engine.songTimeMs(); st.text = el.textContent; }
      const r = el.getBoundingClientRect();
      const c = s.renderer.canvas.getBoundingClientRect();
      if ([...s.renderer.lanes.map((x) => x.rect), ...s.renderer.panels.map((x) => x.rect)].some((x) => hit(r, x, c))) st.overlap++;
    };
    requestAnimationFrame(f);
  })()`);
  await sleep(1000);
  // Enter near the last notes: nothing to skip, and no sound while the song plays; neither
  // for keys that are refused elsewhere (no "can't do that" sound while singing).
  const s0 = await sfxCount(page);
  for (const k of ["Enter", "ArrowUp", "Tab", "Backspace", "Control+R", "Control+N", "Control+O", "Control+U"]) {
    await page.keyboard.press(k);
    await sleep(60);
  }
  await page.keyboard.press("Enter");
  await sleep(400);
  const playing = (await page.evaluate("({ state: window.ugApp.current.state, practice: window.ugApp.current.practice })")) as { state: string; practice: boolean };
  const quiet = await sfxSince(page, s0);
  check(playing.state === "playing" && !playing.practice && quiet.length === 0, "Enter with nothing to skip (and other keys): the song plays on, silently (no refusal sound)", { ...playing, sounds: quiet });
  const shown = await waitFor(page, "window.__outro.firstAt !== null", 12_000);
  const st = (await page.evaluate("window.__outro")) as { firstAt: number | null; text: string | null; overlap: number };
  check(!!shown && st.text === "Enter Skip outro" && st.firstAt! >= last + 2400 && st.firstAt! < last + 3200, "Skip outro shows 2.5 s after the last note", { ...st, last });
  await sleep(500);
  await shot(page, "sing-4-players-skip-outro");
  // Paused: no hint, and Enter belongs to the menu (Resume); its sounds play.
  const s1 = await sfxCount(page);
  await page.keyboard.press("Escape");
  await sleep(300);
  const paused = (await page.evaluate("({ state: window.ugApp.current.state, hint: !!document.querySelector('.sing-hint.visible') })")) as { state: string; hint: boolean };
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await sleep(300);
  const resumed = (await page.evaluate("({ state: window.ugApp.current.state, hint: !!document.querySelector('.sing-hint.visible') })")) as { state: string; hint: boolean };
  const menu = await sfxSince(page, s1);
  check(paused.state === "paused" && !paused.hint && resumed.state === "playing" && resumed.hint, "paused: no Skip outro; Resume brings it back", { paused, resumed });
  check(JSON.stringify(menu) === '["confirm","move","move","confirm"]', "pause menu sounds: open, move, move, Resume (nothing sung near: it may ping)", menu);
  const t = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
  await page.keyboard.press("Enter");
  const res = await waitFor(page, `${screenName} === 'results'`, 5000);
  await page.evaluate("window.__outro.run = false");
  const out = (await page.evaluate("window.__e2e.result()")) as ResultOut;
  const after = await highscoreCount(page, song);
  const decided = out.players.filter((p) => p.summary).every((p) => p.summary!.decided_beats === p.summary!.total_beats);
  check(!!res && t < end - 10_000 && out.completed && !out.finishedEarly && !out.practice && decided && after === before + 2, "Skip outro: results as for a song played to its end (every beat decided, highscores saved)", {
    t: Math.round(t),
    end,
    completed: out.completed,
    early: out.finishedEarly,
    practice: out.practice,
    decided,
    saved: after - before,
  });
  check(st.overlap === 0, "Skip outro hint never covers a lane or the lyrics (4 players)", st.overlap);
  if (nowPlaying) {
    const cleared = await waitFor(page, "!window.ugQueue.view?.now_playing", 5000);
    check(!!cleared, "Skip outro: the queue's now playing is cleared, as for a finished song");
  } else info("queue: no now playing seen during the song (not checked)");
  const muted = (await page.evaluate("window.ugSettings.value.previewMuted")) as boolean;
  if (!muted) {
    const music = await waitFor(page, "(() => { const a = window.ugApp.current.music?.audio; return a && !a.paused ? a.currentTime : null; })()", 15_000);
    check(music !== null, "Skip outro: the results music plays", music);
  } else info("preview muted: results music not checked");
  await backToSelect(page);
}

/** In the page: seeks to just before `ms` and pauses the audio at `ms`; the frame keeps being drawn at that time. */
async function freezeAt(page: Page, ms: number): Promise<void> {
  // play() from a time: also after an earlier freeze left the audio paused.
  await page.evaluate(`window.ugApp.current.engine.play(${ms - 1200})`);
  await page.evaluate(`new Promise((res) => { const e = window.ugApp.current.engine; const f = () => { if (e.songTimeMs() >= ${ms}) { e.pause(); res(); } else requestAnimationFrame(f); }; f(); })`);
  await waitFor(page, `Math.abs(window.ugApp.current.renderer.lastT - ${ms}) < 80`, 3000);
  await sleep(200);
}

/** Pause menu → Finish song (a practice run: seeked) → results → song select. */
async function finishToSelect(page: Page, what: string): Promise<void> {
  await page.evaluate("window.ugApp.current.engine.play()");
  await sleep(200);
  await page.keyboard.press("Escape");
  await sleep(300);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await waitOrFail(page, `${screenName} === 'results'`, `${what}: the results`, 10_000);
  await backToSelect(page);
}

/**
 * Pixel shares in a box of the sing canvas (CSS px): pink (the sung colour), peri (the
 * periwinkle of passed freestyle syllables), light (bright: white text, fills). Page code.
 */
const BOX = `const c = window.ugApp.current.renderer.canvas; const ctx = c.getContext('2d'); const k = c.width / c.getBoundingClientRect().width;
  const box = (x, y, w, h) => { const d = ctx.getImageData(Math.round(x * k), Math.round(y * k), Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))).data; let pink = 0, peri = 0, light = 0; const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) { const r = d[i], g = d[i + 1], b = d[i + 2]; if (r > 200 && g < 150 && b > 160) pink++; if (b > 200 && b - r > 40 && g > 140 && r < 215 && r > 120) peri++; if (r + g + b > 330) light++; }
    return { pink: +(pink / n).toFixed(3), peri: +(peri / n).toFixed(3), light: +(light / n).toFixed(3) }; };`;
type Share = { pink: number; peri: number; light: number };

/**
 * Freestyle notes (UltraStar "F", never graded) must read as not scored, yet not greyed out.
 * One player plays a line that mixes scored and freestyle syllables (seeked: a practice run),
 * with the audio paused at chosen moments while the canvas pixels are read:
 *  - before the line: freestyle syllables are italic and as bright as the scored ones;
 *  - in the middle of a freestyle syllable: its left part is periwinkle, its right part still
 *    white (a wipe, no syllable or word switching all at once);
 *  - past the freestyle run and a scored syllable: passed scored syllables pink, passed
 *    freestyle ones periwinkle and as bright, never pink;
 *  - on the song overview the mixed line is one solid block (not split per note).
 */
async function freestyleTest(page: Page, q: string, mic: string): Promise<void> {
  console.log("\n--- freestyle look");
  await setPlayers(page, [["Fay", mic, "easy"]]);
  const song = await findSong(page, q);
  await page.evaluate(`window.ugApp.sing(${JSON.stringify(song.id)})`);
  await waitOrFail(page, "window.ugApp.current?.state === 'playing' && !!window.ugApp.current.renderer", "the freestyle song to play", 30_000);
  // The title card fades over the screen at first: measure without it.
  await waitFor(page, "!document.querySelector('.title-card')", 20_000);
  await sleep(500);
  // A line of the second verse: scored, then freestyle, then scored syllables.
  const pick = (await page.evaluate(`(() => { const lines = window.ugApp.current.timeline.tracks[0].lines;
    const l = lines.find((l, j) => j >= 4 && l.hasFree && !l.freeLine && l.notes[0].kind !== 'freestyle' && l.notes.some((n, k) => k > 0 && n.kind !== 'freestyle' && l.notes[k - 1].kind === 'freestyle'));
    if (!l) return null; const k = l.notes.findIndex((n, k) => k > 0 && n.kind !== 'freestyle' && l.notes[k - 1].kind === 'freestyle');
    const f = l.notes.findIndex((n) => n.kind === 'freestyle' && n.text.trim().length >= 3);
    const prev = lines[l.index - 1];
    return { index: l.index, before: Math.max(prev ? prev.switchMs + 50 : 0, l.startMs - 300), mid: f < 0 ? null : f, midAt: f < 0 ? 0 : (l.notes[f].startMs + l.notes[f].endMs) / 2,
      at: l.notes[k].startMs + (l.notes[k].endMs - l.notes[k].startMs) * 0.6 }; })()`)) as { index: number; before: number; mid: number | null; midAt: number; at: number } | null;
  if (!check(!!pick, "the freestyle song has a line mixing scored and freestyle notes")) return;
  const measure = `(() => { ${BOX} const r = window.ugApp.current.renderer; const t = r.lastT; const P = r.panels[0]; const L = P.layout; const line = P.line;
    const syllables = line.notes.map((n, i) => { const x = P.x0 + L.xs[i], w = L.ws[i]; const top = P.y - L.size * 0.72, hh = L.size * 0.72;
      return { text: n.text, free: n.kind === 'freestyle', passed: t >= n.endMs, letters: box(x, top, w, hh), left: box(x, top, w * 0.3, hh), right: box(x + w * 0.7, top, w * 0.3, hh) }; });
    const o = r.overview; const span = o.endMs - o.startMs; const xOf = (ms) => o.barX + (Math.min(span, Math.max(0, ms - o.startMs)) / span) * o.barW;
    const x1 = xOf(line.startMs), x2 = xOf(line.endMs);
    const block = [0.15, 0.5, 0.85].map((f) => box(x1 + (x2 - x1) * 0.3, o.barY + o.barH * f - 0.5, Math.max(1, (x2 - x1) * 0.4), 1));
    return { t: Math.round(t), line: line.index, italic: L.italic, font: L.font, syllables, block }; })()`;
  type Syl = { text: string; free: boolean; passed: boolean; letters: Share; left: Share; right: Share };
  type Look = { t: number; line: number; italic: string; font: string; syllables: Syl[]; block: Share[] };
  const fmt = (l: Look) => l.syllables.map((x) => `${x.free ? "F" : "S"}${x.passed ? "+" : "-"}${x.text.trim()} light ${x.letters.light} pink ${x.letters.pink} peri ${x.letters.peri}`);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  // Before the line: all white; freestyle italic and as bright as scored.
  await freezeAt(page, pick!.before);
  const ahead = (await page.evaluate(measure)) as Look;
  await shot(page, "sing-freestyle-ahead");
  const sAhead = ahead.syllables.filter((x) => !x.free && x.text.trim());
  const fAhead = ahead.syllables.filter((x) => x.free && x.text.trim());
  check(ahead.line === pick!.index && fAhead.length >= 1 && sAhead.length >= 2 && ahead.syllables.every((x) => !x.passed && x.letters.pink === 0 && x.letters.peri < 0.02) &&
      avg(fAhead.map((x) => x.letters.light)) >= 0.75 * avg(sAhead.map((x) => x.letters.light)) && /italic/.test(ahead.italic) && !/italic/.test(ahead.font),
    "lyrics ahead of the playhead: freestyle syllables italic, as bright as scored ones (not dimmed)", fmt(ahead));
  // In the middle of a freestyle syllable: wiped on the left, white on the right.
  if (pick!.mid !== null) {
    await freezeAt(page, pick!.midAt);
    const mid = ((await page.evaluate(measure)) as Look).syllables[pick!.mid];
    await shot(page, "sing-freestyle-wipe");
    check(mid.free && mid.left.peri >= 0.05 && mid.left.pink === 0 && mid.right.peri < 0.01 && mid.right.light >= 0.05,
      "a freestyle syllable being sung wipes left to right to periwinkle (no pink, no switch all at once)", mid);
  }
  // Past the freestyle run and a scored syllable after it.
  await freezeAt(page, pick!.at);
  const look = (await page.evaluate(measure)) as Look;
  await shot(page, "sing-freestyle");
  const scoredPassed = look.syllables.filter((x) => !x.free && x.passed && x.text.trim());
  const free = look.syllables.filter((x) => x.free && x.text.trim());
  check(look.line === pick!.index && scoredPassed.length >= 2 && free.length >= 1 && free.every((x) => x.passed) &&
      scoredPassed.every((x) => x.letters.pink >= 0.15) && free.every((x) => x.letters.pink === 0 && x.letters.peri >= 0.15) &&
      avg(free.map((x) => x.letters.peri)) >= 0.6 * avg(scoredPassed.map((x) => x.letters.pink)),
    "lyrics: passed scored syllables are filled pink, passed freestyle ones periwinkle (as bright, never pink)", fmt(look));
  check(look.block.every((b) => b.light >= 0.5 && b.pink === 0), "song overview: the mixed line is one solid block (top, middle and bottom filled)", look.block);
  await finishToSelect(page, "the freestyle song");
}

/**
 * A rap song with hundreds of tiny freestyle notes between scored rap notes, and lines that
 * are (almost) all freestyle, at two players: on the song overview each lane shows one shape
 * per line (no per-note pieces: across the bar the lit runs are at most one per line); a
 * freestyle line is a thin band in the middle of the lane, a scored one fills the lane.
 */
async function rapOverviewTest(page: Page, q: string, l: string, r: string): Promise<void> {
  console.log("\n--- freestyle on the song overview (rap song)");
  await setPlayers(page, [["Fay", l, "easy"], ["Gus", r, "easy"]]);
  const song = await findSong(page, q);
  await page.evaluate(`window.ugApp.sing(${JSON.stringify(song.id)})`);
  await waitOrFail(page, "window.ugApp.current?.state === 'playing' && !!window.ugApp.current.renderer", "the rap song to play", 30_000);
  await waitFor(page, "!document.querySelector('.title-card')", 20_000);
  const chart = (await page.evaluate(`(() => { const lines = window.ugApp.current.timeline.tracks[0].lines;
    return { lines: lines.length, freeLines: lines.filter((l) => l.freeLine).length, notes: lines.reduce((a, l) => a + l.notes.length, 0),
      tinyFree: lines.reduce((a, l) => a + l.notes.filter((n) => n.kind === 'freestyle' && n.endMs - n.startMs < 200).length, 0),
      mixed: lines.filter((l) => !l.freeLine && l.notes.filter((n) => n.kind === 'freestyle').length >= 5).length, first: lines[0].startMs }; })()`)) as
    { lines: number; freeLines: number; notes: number; tinyFree: number; mixed: number; first: number };
  check(chart.freeLines >= 3 && chart.mixed >= 3 && chart.tinyFree >= 50, "the rap song: many tiny freestyle notes in scored lines, and freestyle lines", chart);
  // Everything ahead of the playhead (neutral blocks): just after the first line starts.
  await freezeAt(page, chart.first + 50);
  await shot(page, "sing-rap-overview");
  const bar = (await page.evaluate(`(() => { const r = window.ugApp.current.renderer; const o = r.overview; const c = r.canvas; const ctx = c.getContext('2d'); const k = c.width / c.getBoundingClientRect().width;
    const u = r.h / 1080; const lh = o.laneH(u, 2); const span = o.endMs - o.startMs; const xOf = (ms) => o.barX + (Math.min(span, Math.max(0, ms - o.startMs)) / span) * o.barW;
    const X0 = Math.round(o.barX * k), X1 = Math.round((o.barX + o.barW) * k); const px = Math.round(xOf(r.lastT) * k);
    const img = ctx.getImageData(0, 0, c.width, c.height).data; const sum = (x, y) => { const i = (y * c.width + x) * 4; return img[i] + img[i + 1] + img[i + 2]; };
    const lanes = [0, 1].map((s) => { const top = (o.barY + s * (lh + 2 * u)) * k; const mid = Math.round(top + lh * k / 2);
      const bg = sum(Math.round(o.barX * k) - 3, mid) + 45; const lit = (x) => [-1, 0, 1].some((d) => sum(x, mid + d) > bg);
      let runs = 0, on = false; for (let x = X0; x <= X1; x++) { if (Math.abs(x - px) <= 6 * k) { on = false; continue; } const v = lit(x); if (v && !on) runs++; on = v; }
      const profile = (line) => { const x = Math.round(xOf((line.startMs + line.endMs) / 2) * k); let n = 0; for (let y = Math.round(top); y < Math.round(top + lh * k); y++) if (sum(x, y) > bg) n++; return n; };
      const lines = r.overview.timeline.tracks[0].lines.filter((l) => l.startMs > r.lastT + 200 && xOf(l.endMs) - xOf(l.startMs) > 8);
      const fl = lines.find((l) => l.freeLine), sl = lines.find((l) => !l.freeLine && l.hasFree);
      return { runs, free: fl ? profile(fl) : -1, scored: sl ? profile(sl) : -1, laneRows: +(lh * k).toFixed(1) }; });
    return { lanes, lines: r.overview.timeline.tracks[0].lines.length }; })()`)) as { lanes: { runs: number; free: number; scored: number; laneRows: number }[]; lines: number };
  check(bar.lanes.every((x) => x.runs >= bar.lines * 0.6 && x.runs <= bar.lines + 1),
    "song overview: one shape per line in every lane, nothing per note (lit runs across the bar ≤ lines)", bar);
  check(bar.lanes.every((x) => x.free > 0 && x.free <= x.laneRows * 0.6 && x.scored >= x.laneRows * 0.8),
    "song overview: a freestyle line is a thin band in the lane, a mixed rap line fills it", bar);
  await finishToSelect(page, "the rap song");
  // Back on song select the song just sung is selected (in the list, previewing unless muted).
  const back = await waitFor<{ id: string; zone: string; preview: string | null; muted: boolean }>(page, `(() => { const s = window.ugApp.select; const f = s.focused();
    return f && f.id === ${JSON.stringify(song.id)} && s.zone === 'grid' && (s.preview.muted || s.preview.playingId === f.id) ? { id: f.id, zone: s.zone, preview: s.preview.playingId, muted: s.preview.muted } : null; })()`, 6000);
  check(!!back, "back on song select, the song just sung is selected (and previews)", back ?? (await page.evaluate("({ id: window.ugApp.select.focused()?.id, zone: window.ugApp.select.zone, preview: window.ugApp.select.preview.playingId })")));
}

/**
 * The window hidden while a song plays: the compositor stops animation frames, so scoring
 * and the end-of-song check run from the sing screen's stall watchdog (a timer). Scoring
 * must keep advancing and the song must reach the results while the window stays hidden.
 */
async function hiddenWindowTest(app: ElectronApplication, page: Page, song: SongRef, mic: string, firstNoteMs: number): Promise<void> {
  console.log("\n--- hidden window");
  const win = (fn: string) =>
    app.evaluate(({ BrowserWindow }, f) => {
      const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().startsWith("http"))!;
      // eslint-disable-next-line no-new-func
      return new Function("w", f)(w);
    }, fn);
  await setPlayers(page, [["Hidden", mic, "medium"]]);
  // 14 s from the first note: hidden after ~3 s, it ends ~11 s later, unseen.
  await page.evaluate(`window.ugApp.sing(${JSON.stringify(song.id)}, { fromMs: ${firstNoteMs}, toMs: ${firstNoteMs + 14_000} })`);
  await waitOrFail(page, "window.ugApp.current?.state === 'playing'", "the song to play", 30_000);
  await sleep(3000);
  const sample = () =>
    page.evaluate(`(() => { const s = window.ugApp.current; const c = window.__hid;
      return { screen: ${screenName}, decided: s.scoring?.[0]?.scorer.decidedUntilMs ?? null, stalled: s.stalledSteps ?? null, song: s.engine?.songTimeMs() ?? null, raf: c ? c.raf : 0 }; })()`) as Promise<{ screen: string; decided: number | null; stalled: number | null; song: number | null; raf: number }>;
  await page.evaluate("(() => { const c = window.__hid = { raf: 0 }; (function f() { c.raf++; requestAnimationFrame(f); })(); })()");
  const a = await sample();
  await win("w.hide()");
  try {
    await sleep(4000);
    const b = await sample();
    const rafPerS = (b.raf - a.raf) / 4;
    info(`hidden 4 s: ${rafPerS.toFixed(1)} animation frames/s, watchdog steps ${a.stalled} -> ${b.stalled}, scoring decided ${a.decided?.toFixed(0)} -> ${b.decided?.toFixed(0)} ms, song ${a.song?.toFixed(0)} -> ${b.song?.toFixed(0)} ms`);
    if (rafPerS < 5) {
      check((b.stalled ?? 0) > (a.stalled ?? 0) && (b.decided ?? 0) > (a.decided ?? 0) + 2000, "hidden window: the stall watchdog keeps scoring advancing", { a, b });
    } else info("animation frames kept running while hidden on this system: the watchdog was not needed");
    // Still hidden: the song ends and the results come up.
    const res = await waitFor<string>(page, `${screenName} === 'results' && 'results'`, 20_000);
    const hidden = (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && !w.isVisible()))) as boolean;
    check(res === "results" && hidden, "hidden window: a song that ends while hidden goes to the results", { screen: await page.evaluate(screenName), hidden });
  } finally {
    await win("w.showInactive()");
  }
  await waitFor(page, `${screenName} === 'results'`, 5000);
  await backToSelect(page);
}

/** Logs and checks the sung-note display stats of a run (see watchDisplay). */
interface DisplayStat {
  name: string;
  frames: number;
  notes: number;
  old: { p50: number; p95: number; rowsPerNote: number; tipFlipsPerNote: number; onsetP50: number };
  new: { p50: number; p95: number; rowsPerNote: number; tipFlipsPerNote: number; onsetP50: number };
}
function reportDisplay(label: string, stats: DisplayStat[] | null, maxP95: number, singsOnPitch: boolean[]): void {
  for (const [i, d] of (stats ?? []).entries()) {
    info(`${label} ${d.name}: cursor-to-fill gap (ms) before p50 ${d.old.p50} p95 ${d.old.p95} -> now p50 ${d.new.p50} p95 ${d.new.p95}; rows per note ${d.old.rowsPerNote} -> ${d.new.rowsPerNote}; tip row changes per note ${d.old.tipFlipsPerNote} -> ${d.new.tipFlipsPerNote}; bar starts after the note start (p50) ${d.old.onsetP50} -> ${d.new.onsetP50} ms (${d.frames} frames, ${d.notes} notes)`);
    check(d.frames > 200 && d.new.p95 <= maxP95, `${label} ${d.name}: sung fill reaches the cursor (gap p95 ≤ ${maxP95} ms)`, { now: d.new, before: d.old });
    // Steady pitch (on the note, or a constant semitone off): one steady row per note.
    if (singsOnPitch[i]) check(d.new.rowsPerNote <= 1.25 && d.new.tipFlipsPerNote <= 0.25, `${label} ${d.name}: steady singing draws on one steady row`, d.new);
  }
}

/** Per player: what the pitch dot showed during a run (see watchDots). */
interface DotStat {
  name: string;
  frames: number;
  inNote: number;
  geomN: number;
  geomBad: number;
  firstBad: unknown;
  maxR: number;
  laneH: number;
  shownShare: number | null;
  onTubeShare: number | null;
  refShare: number | null;
}

/**
 * Logs and checks the pitch dots of a run. `onTube[i]`: true when player i's singing is
 * accepted by the scorer (the dot must sit on the tube), false when it is not (off the tube),
 * `smooth`: with "Smooth pitch dot" the dot is at the exact pitch, whatever the difficulty accepts.
 * null: not checked (e.g. singing late: the dot shows the previous note's pitch).
 */
function reportDots(label: string, stats: DotStat[] | null, onTube: (boolean | null)[], minShown = 0.9, smooth = false): void {
  const st = stats ?? [];
  check(st.length === onTube.length, `${label}: every scored player has a pitch dot`, st.map((d) => d.name));
  for (const [i, d] of st.entries()) {
    info(`${label} ${d.name}: pitch dot shown in ${d.shownShare} of note frames, on the tube in ${d.onTubeShare}, folded to the sounding note in ${d.refShare}; geometry ${d.geomN - d.geomBad}/${d.geomN} frames ok; core radius ${d.maxR.toFixed(1)} px in a ${d.laneH.toFixed(0)} px lane`);
    check(d.geomN > 100 && d.geomBad === 0, `${label} ${d.name}: the pitch dot stays on the playhead, inside the lane`, { geomN: d.geomN, geomBad: d.geomBad, firstBad: d.firstBad });
    check(d.maxR > 0 && d.maxR <= d.laneH * 0.03, `${label} ${d.name}: the pitch dot is small (core radius ≤ 3 % of the lane height)`, { r: d.maxR, laneH: d.laneH });
    check(d.inNote > 50 && (d.shownShare ?? 0) >= minShown && (d.refShare ?? 0) >= 0.99, `${label} ${d.name}: the pitch dot shows while a note is sung, folded to that note`, d);
    if (onTube[i] === true) check((d.onTubeShare ?? 0) >= 0.9, `${label} ${d.name}: singing the scorer accepts puts the dot on the tube`, d);
    if (onTube[i] === false) check((d.onTubeShare ?? 1) <= 0.1, `${label} ${d.name}: ${smooth ? "smooth: a semitone off shows beside the tube" : "singing the scorer rejects keeps the dot off the tube"}`, d);
  }
}

/**
 * Pitch dot before the first note (intro fixture, one player on Hard): a hum `humMidi`
 * (three semitones from the first note, in another octave) shows on the playhead three
 * semitones from the first note's tube; silence hides it; Settings → Pitch dot Off hides
 * it (while the mic still hears the hum), On brings it back; the pause menu hides it.
 */
async function pitchDotIntroTest(page: Page, q: string, key: string, part: Part, humMidi: number, since: number): Promise<void> {
  console.log("\n--- pitch dot in the intro");
  await setPlayers(page, [["Tuner", key, "hard"]]);
  const song = await findSong(page, q);
  await page.evaluate((o) => (window as unknown as { __e2e: { startSing(o: unknown): boolean } }).__e2e.startSing(o), { songId: song.id, key, part, timeoutMs: 120_000, since });
  const playing = await waitFor<string>(page, "(window.ugApp.current?.state === 'playing' || window.ugApp.current?.state === 'error') && window.ugApp.current.state", 150_000);
  if (playing !== "playing") {
    check(false, "pitch dot intro: starts aligned to the recording", { state: playing, err: await page.evaluate("window.__run?.error ?? null") });
    return;
  }
  const at = (await page.evaluate("window.__run.atCtx")) as number;
  const untilCtx = (s: number) => waitFor(page, `window.ugMics().ctx.currentTime > ${at + s}`, 30_000);
  const sample = () =>
    page.evaluate(`(() => { const s = window.ugApp.current; const r = s.renderer; const tr = s.timeline.tracks[s.players[0].track];
      const ref = tr.lines.flatMap((l) => l.notes).find((n) => n.kind === 'normal' || n.kind === 'golden');
      return { t: r.lastT, firstNoteMs: s.timeline.firstNoteMs, dot: { ...r.dots[0] }, show: r.showDots, voice: s.players[0].mic.voice,
        ref: { startMs: ref.startMs, lanePitch: ref.lanePitch, midi: ref.pitch + 60, inFirstLine: tr.lines[0].notes.includes(ref) }, low: tr.lines[0].low, areaX: r.lanes[0].notes.x }; })()`) as Promise<{
      t: number;
      firstNoteMs: number;
      dot: { alpha: number; x: number; lane: number; edge: number; refStartMs: number };
      show: boolean;
      voice: boolean;
      ref: { startMs: number; lanePitch: number; midi: number; inFirstLine: boolean };
      low: number;
      areaX: number;
    }>;
  await untilCtx(4.5);
  const a = await sample();
  await shot(page, "sing-pitch-dot-intro");
  // The hum folded to the first note's octave: d semitones from it (|d| = 3: drawn at its true distance on Hard).
  let d = (((humMidi - a.ref.midi) % 12) + 18) % 12 - 6;
  if (Math.abs(d) !== 3) d = Math.sign(d) * 3; // (never: the hum is chosen 3 semitones away)
  const want = Math.min(a.low + 16.1, Math.max(a.low - 1.1, a.ref.lanePitch + d));
  check(
    a.t < a.firstNoteMs - 1000 && a.dot.alpha > 0.9 && a.dot.refStartMs === a.ref.startMs && a.ref.inFirstLine && Math.abs(a.dot.lane - want) <= 0.35 && Math.abs(a.dot.x - a.areaX) < 0.75,
    "pitch dot: humming in the intro shows the dot on the waiting playhead, at the hum folded to the first note's octave",
    { ...a, humMidi, wantLane: want },
  );
  await untilCtx(7.8);
  const b = await sample();
  check(b.t < b.firstNoteMs && b.dot.alpha === 0, "pitch dot: silence hides it", b);
  await page.evaluate("window.ugSettings.update({ pitchDot: false })");
  await untilCtx(11);
  const c = await sample();
  await page.evaluate("window.ugSettings.update({ pitchDot: true })");
  await untilCtx(13);
  const e = await sample();
  check(c.voice && c.dot.alpha === 0 && !c.show && e.dot.alpha > 0.9, "pitch dot: Settings → Pitch dot Off hides it while the mic hears the hum, On shows it again", { off: c, on: e });
  await page.keyboard.press("Escape");
  await sleep(300);
  const f = await sample();
  check(f.voice && !f.show && f.dot.alpha === 0, "pitch dot: hidden behind the pause menu", f);
  // Quit to song select.
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await waitOrFail(page, `${screenName} === 'select'`, "song select", 10_000);
}

/** --display: cursor-to-fill gap and row stability, local and phone, voice-like and sine. */
async function displayTests(page: Page, misty: SongRef, parts: Record<string, Part>, phoneWav: string, short: Excerpt, L: string, R: string): Promise<void> {
  await setPlayers(page, [
    ["Voice L", L, "hard"],
    ["Sine R", R, "hard"],
  ]);
  const during = (label: string, maxP95: number, onPitch: boolean[]) => async (page: Page) => {
    await page.evaluate("window.__e2e.watchDisplay()");
    await sleep(short.toMs - short.fromMs - 3000);
    reportDisplay(label, (await page.evaluate("window.__e2e.displayStats()")) as DisplayStat[], maxP95, onPitch);
    await shot(page, `display-${label}`);
  };
  const r = await alignedRun(page, { songId: misty.id, key: L, part: parts.DV, ex: short, label: "display local", during: during("local", 40, [true, true]) });
  if (r) await backToSelect(page);

  const url = (await waitFor<string>(page, "window.ugMics().phones.phoneUrl", 10_000))!;
  const browser = await chromium.launch({
    executablePath: findChromium(),
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${phoneWav}`, "--ignore-certificate-errors"],
  });
  try {
    const pctx = await browser.newContext({ ignoreHTTPSErrors: true });
    await automate(pctx);
    const phone = await pctx.newPage();
    await phone.goto(url);
    await phone.fill("#name", "Phone");
    await phone.click("#start");
    const key = await waitFor<string>(page, "window.ugMics().list().find(m => m.kind === 'phone' && m.connected)?.key", 15_000);
    check(!!key, "phone appears as a mic", { url, key });
    if (!key) return;
    await setPlayers(page, [["Phone voice", key, "hard"]], { [key]: 0 });
    const v = await alignedRun(page, { songId: misty.id, key, part: parts.PDV, ex: short, label: "display phone voice", during: during("phone-voice", 80, [true]) });
    if (v) await backToSelect(page);
    await setPlayers(page, [["Phone sine", key, "medium"]], { [key]: 0 });
    const s = await alignedRun(page, { songId: misty.id, key, part: parts.PDS, ex: short, label: "display phone sine", during: during("phone-sine", 80, [true]) });
    if (s) await backToSelect(page);
  } finally {
    await browser.close();
  }
}

async function phoneTests(
  page: Page,
  misty: SongRef,
  voice: VoiceChart,
  parts: Record<string, Part>,
  phoneWav: string,
  full: Excerpt,
  short: Excerpt,
  shortBeats: number,
): Promise<void> {
  console.log("\n--- phone path");
  const url = await waitOrFail<string>(page, "window.ugMics().phones.phoneUrl", "the phone URL", 10_000);
  const browser = await chromium.launch({
    executablePath: findChromium(),
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${phoneWav}`, "--ignore-certificate-errors"],
  });
  try {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
    await automate(ctx);
    const phone = await ctx.newPage();
    phone.on("pageerror", (e) => info(`[phone exception] ${e.message}`));
    await phone.goto(url);
    await phone.fill("#name", "Phone");
    await phone.click("#start");
    const key = await waitFor<string>(page, "window.ugMics().list().find(m => m.kind === 'phone' && m.connected)?.key", 15_000);
    check(!!key, "phone appears as a mic", { url, key });
    if (!key) return;
    info(`phone page: ${await phone.locator("#rtt").textContent()} rtt, ${await phone.locator("#rate").textContent()}`);
    await page.evaluate(`window.ugApp.micSetup(() => window.ugApp.show(window.ugApp.select))`);
    await sleep(1200);
    const rows = (await page.evaluate("[...document.querySelectorAll('.mics-list .mic-row')].map((e) => e.dataset.device)")) as string[];
    const firstSection = await page.evaluate("document.querySelector('.mics-section-title')?.firstChild.textContent");
    check(rows[0] === key && firstSection === "Phones" && rows.length > 1 && rows.slice(1).every((k) => !k.startsWith("phone:")), "mic setup: the phone is listed first, above the local inputs", { firstSection, rows });
    await shot(page, "mic-setup-phone");
    await page.keyboard.press("Escape");

    await setPlayers(
      page,
      [
        ["Phone Hard", key, "hard"],
        ["Phone Medium", key, "medium"],
        ["Phone Easy", key, "easy"],
      ],
      { [key]: 0 },
    );
    // PA: perfect, with a dropped connection in the middle.
    let dropInfo: unknown = null;
    const pa = await alignedRun(page, {
      songId: misty.id,
      key,
      part: parts.PA,
      ex: full,
      label: "phone A (full song, connection dropped at ~30 s)",
      voice,
      shotAtS: 22,
      shotName: "sing-3-players-phone",
      during: async (p) => {
        await sleep(8000);
        await phone.evaluate("window.ugMic.drop()");
        const seen: string[] = [];
        for (let i = 0; i < 30; i++) {
          seen.push((await p.evaluate("window.ugApp.current.players[0].mic.status")) as string);
          await sleep(100);
        }
        const back = await waitFor(p, `window.ugMics().info(${JSON.stringify(key)})?.connected && window.ugApp.current.players[0].mic.status === 'ok'`, 15_000);
        dropInfo = { statuses: [...new Set(seen)], reconnected: !!back };
      },
    });
    if (pa) {
      pa.players.forEach((p) => info(describe(p)));
      const sc = pa.players.map((p) => p.summary!.score.total);
      check((dropInfo as { reconnected: boolean }).reconnected, "phone: reconnects after a dropped connection mid-song", dropInfo);
      check(sc[0] >= 9000, "phone: perfect singing scores near 10000 on Hard despite the dropped connection", sc[0]);
      await backToSelect(page);
    }
    // PB: a semitone too high.
    const pb = await alignedRun(page, {
      songId: misty.id,
      key,
      part: parts.PB,
      ex: short,
      label: "phone B (semitone too high)",
      during: async (p) => {
        await p.evaluate("window.ugSettings.update({ smoothPitchDot: true })");
        await p.evaluate("window.__e2e.watchDots()");
        await sleep(20_000);
        // Phone frames come in ~20 ms batches: shown a little less often, the same placement.
        reportDots("phone B (3 players)", (await p.evaluate("window.__e2e.dotStats()")) as DotStat[], [false, false, false], 0.85, true);
      },
    });
    if (pb) {
      pb.players.forEach((p) => info(describe(p, shortBeats)));
      const hb = pb.players.map((p) => p.summary!.hit_beats);
      check(hb[0] < shortBeats * 0.1, "phone: a semitone too high fails on Hard", hb[0]);
      check(hb[1] >= shortBeats * 0.95 && hb[2] >= shortBeats * 0.95, "phone: a semitone too high passes on Medium and Easy", hb.slice(1));
      await backToSelect(page);
    }
    // PC: 300 ms late, uncalibrated.
    const pc = await alignedRun(page, { songId: misty.id, key, part: parts.PC, ex: short, label: "phone C (300 ms late, uncalibrated)" });
    if (pc) {
      pc.players.forEach((p) => info(describe(p, shortBeats)));
      await backToSelect(page);
    }
    const cal = (await page.evaluate((o) => (window as unknown as { __e2e: { calibrate(o: unknown): Promise<unknown> } }).__e2e.calibrate(o), {
      key,
      part: parts.PCAL,
      timeoutMs: 120_000,
    })) as { leadS: number; results: { key: string; ok: boolean; offsetMs: number; spreadMs: number; heard: number }[] };
    info(`phone calibration (lead ${cal.leadS.toFixed(3)} s): ${JSON.stringify(cal.results.filter((r) => r.key === key))}`);
    const cp = cal.results.find((r) => r.key === key);
    check(!!cp?.ok && Math.abs(cp.offsetMs - 300) <= 20, "phone: calibration measures ~300 ms and is applied", cp);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await waitOrFail(page, `${screenName} === 'select'`, "song select", 5000);
    const pd = await alignedRun(page, { songId: misty.id, key, part: parts.PD, ex: short, label: "phone D (300 ms late, calibrated)" });
    if (pd && pc) {
      pd.players.forEach((p) => info(describe(p, shortBeats)));
      const late = pc.players[0].summary!.hit_beats;
      const fixed = pd.players[0].summary!.hit_beats;
      check(late < shortBeats * 0.85, "phone: singing 300 ms late loses points", { late, shortBeats });
      check(fixed >= shortBeats * 0.95, "phone: calibration recovers the points", { fixed, shortBeats });
      await backToSelect(page);
    }
  } finally {
    await browser.close();
  }
}

void main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
