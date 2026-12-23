/**
 * Memory soak: plays many songs in a row through the normal path and records, after each
 * one (back in song select, after a forced GC), what the processes hold. It answers whether
 * the renderer's memory levels off over an evening of songs (docs/performance.md).
 *
 * Each song goes song select → (search, focus: the preview plays) → Enter → sing (4 players
 * on the two channels of Chromium's fake microphone, video) → its natural end → results →
 * Enter → song select. "Full" songs play from start to end; the others play 30 s, then jump
 * to 30 s before the end and play that to the end (the same end-of-song path, shorter).
 *
 *   node e2e/soak.mts --library DIR [--songs 40] [--full 10] [--seed 1] [--excerpt-s 30]
 *       [--out DIR] [--max-full-s 330]
 *   (pnpm soak --library DIR …)
 *
 * The game is started without Playwright and driven over a plain DevTools connection
 * (perf-lib `launchRaw`): Playwright enables DevTools' network agent, which keeps a copy of
 * every response body in the renderer and would add ~175 MiB that a real session never has.
 *
 * Writes soak.json (one record per song), soak.md (the table) and soak-memory.svg to --out
 * (default testdata/generated/soak/<time>/). Song names never appear in the output, only
 * the song ids in soak.json. Allow about 75 minutes for 40 songs with 10 full ones.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchRaw, loadNote, pcts, procCpuMs, ROOT, sleep, type RawLaunched } from "./perf-lib.mts";

type Launched = RawLaunched;

/** Waits for a page expression to be truthy; null on timeout. */
async function waitFor<T>(L: Launched, expr: string, timeoutMs = 30_000, everyMs = 50): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = (await L.evaluate<T>(expr).catch(() => null)) as T | null;
    if (v) return v;
    await sleep(everyMs);
  }
  return null;
}

/** CPU time (ms) per process type, to diff. */
function cpuTimes(L: Launched): { at: number; ms: Record<string, number> } {
  const ms: Record<string, number> = {};
  for (const p of L.processes()) ms[p.type] = (ms[p.type] ?? 0) + procCpuMs(p.pid);
  if (L.srvPid) ms.server = procCpuMs(L.srvPid);
  return { at: performance.now(), ms };
}

function cpuPercent(a: ReturnType<typeof cpuTimes>, b: ReturnType<typeof cpuTimes>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(b.ms)) out[k] = ((b.ms[k] - (a.ms[k] ?? 0)) / (b.at - a.at)) * 100;
  return out;
}

function opt(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const library = opt("library");
if (!library) {
  console.error("usage: node e2e/soak.mts --library DIR [--songs 40] [--full 10] [--seed 1] [--excerpt-s 30] [--out DIR]");
  process.exit(2);
}
const LIB = path.resolve(library);
const SONGS = Number(opt("songs", "40"));
const FULL = Number(opt("full", "10"));
const SEED = Number(opt("seed", "1"));
const EXCERPT_S = Number(opt("excerpt-s", "30"));
const MAX_FULL_S = Number(opt("max-full-s", "330"));
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.resolve(opt("out", path.join(ROOT, "testdata/generated/soak", stamp))!);
mkdirSync(OUT, { recursive: true });

/** Deterministic shuffle (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --------------------------------------------------------------------------- process memory

/** Resident, proportional and private memory (MiB) of a process, from smaps_rollup. */
function smaps(pid: number): { rss: number; pss: number; priv: number } {
  try {
    const s = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(s)?.[1] ?? NaN);
    return { rss: kb("Rss") / 1024, pss: kb("Pss") / 1024, priv: (kb("Private_Clean") + kb("Private_Dirty")) / 1024 };
  } catch {
    return { rss: NaN, pss: NaN, priv: NaN };
  }
}

function fds(pid: number): number {
  try {
    return readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return NaN;
  }
}


/** Live JS objects of some DOM/Web Audio types (DevTools `queryObjects`), with AudioBuffer bytes. */
async function liveObjects(L: Launched): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const name of ["AudioContext", "AudioBuffer", "AudioBufferSourceNode", "HTMLVideoElement", "HTMLAudioElement", "HTMLCanvasElement", "HTMLImageElement", "ImageBitmap"]) {
    const proto = (await L.send("Runtime.evaluate", { expression: `${name}.prototype` })) as { result: { objectId?: string } };
    if (!proto.result.objectId) continue;
    const q = (await L.send("Runtime.queryObjects", { prototypeObjectId: proto.result.objectId })) as { objects: { objectId: string } };
    const fn =
      name === "AudioBuffer"
        ? "function() { return [this.length, this.reduce((a, b) => a + b.length * b.numberOfChannels * 4, 0)]; }"
        : "function() { return [this.length, 0]; }";
    const r = (await L.send("Runtime.callFunctionOn", { objectId: q.objects.objectId, functionDeclaration: fn, returnByValue: true })) as { result: { value: [number, number] } };
    out[name] = r.result.value[0];
    if (name === "AudioBuffer") out.AudioBufferMiB = r.result.value[1] / 1048576;
    await L.send("Runtime.releaseObjectGroup", { objectGroup: "" }).catch(() => {});
    await L.send("Runtime.releaseObject", { objectId: q.objects.objectId }).catch(() => {});
    await L.send("Runtime.releaseObject", { objectId: proto.result.objectId }).catch(() => {});
  }
  return out;
}

interface Snapshot {
  renderer: { rss: number; pss: number; priv: number };
  gpu: { rss: number; pss: number; priv: number };
  browser: { rss: number; pss: number; priv: number };
  audio: { rss: number; pss: number; priv: number };
  serverRss: number;
  heapMiB: number;
  dom: { documents: number; nodes: number; jsEventListeners: number };
  objects: Record<string, number>;
  fds: Record<string, number>;
  underrun: { events: number; seconds: number };
  pageErrors: string[];
}

async function snapshot(L: Launched): Promise<Snapshot> {
  await L.send("HeapProfiler.collectGarbage");
  await sleep(300);
  await L.send("HeapProfiler.collectGarbage");
  await sleep(300);
  const heap = (await L.send("Runtime.getHeapUsage")) as { usedSize: number };
  const dom = (await L.send("Memory.getDOMCounters")) as Snapshot["dom"];
  const objects = await liveObjects(L);
  const procs = L.processes();
  const sum = (ps: typeof procs) => ps.map((p) => smaps(p.pid)).reduce((a, b) => ({ rss: a.rss + b.rss, pss: a.pss + b.pss, priv: a.priv + b.priv }), { rss: 0, pss: 0, priv: 0 });
  const tab = procs.filter((p) => p.type === "renderer");
  const gpu = procs.filter((p) => p.type === "gpu");
  const browser = procs.filter((p) => p.type === "browser");
  const audio = procs.filter((p) => p.type === "audio");
  const underrun = (await L.evaluate("(() => { const s = window.ugMics().ctx.playbackStats; return s ? { events: s.underrunEvents, seconds: s.underrunDuration } : { events: NaN, seconds: NaN }; })()")) as Snapshot["underrun"];
  const pageErrors = (await L.evaluate<string[]>("window.__soakErrors || []")) ?? [];
  return {
    pageErrors,
    renderer: sum(tab),
    gpu: sum(gpu),
    browser: sum(browser),
    audio: sum(audio),
    serverRss: L.srvPid ? smaps(L.srvPid).rss : NaN,
    heapMiB: heap.usedSize / 1048576,
    dom,
    objects,
    fds: { renderer: tab.reduce((a, p) => a + fds(p.pid), 0), gpu: gpu.reduce((a, p) => a + fds(p.pid), 0), browser: browser.reduce((a, p) => a + fds(p.pid), 0), server: L.srvPid ? fds(L.srvPid) : NaN },
    underrun,
  };
}

// ------------------------------------------------------------------------------------ songs

interface Pick {
  id: string;
  title: string;
  lenMs: number;
  full: boolean;
}

async function pickSongs(L: Launched): Promise<Pick[]> {
  const all = (await L.evaluate(`(async () => { const out = []; for (let o = 0; ; o += 500) {
    const p = await (await fetch('/api/v1/songs?limit=500&offset=' + o)).json(); out.push(...p.items); if (out.length >= p.total) break; }
    return out.filter((s) => s.playable && s.has_video && !s.duet && s.notes_end_ms > 60000).map((s) => ({ id: s.id, title: s.title, lenMs: s.notes_end_ms })); })()`)) as Omit<Pick, "full">[];
  const r = rng(SEED);
  const shuffled = all.map((s) => ({ s, k: r() })).sort((a, b) => a.k - b.k).map((x) => x.s);
  const fullOnes = shuffled.filter((s) => s.lenMs < MAX_FULL_S * 1000).slice(0, FULL);
  const rest = shuffled.filter((s) => !fullOnes.includes(s)).slice(0, SONGS - fullOnes.length);
  // Full plays spread evenly through the run.
  const out: Pick[] = [];
  const every = SONGS / Math.max(1, fullOnes.length);
  for (let i = 0, f = 0, e = 0; i < SONGS; i++) {
    const wantFull = f < fullOnes.length && i >= Math.round(f * every + every / 2 - 1);
    if (wantFull) out.push({ ...fullOnes[f++], full: true });
    else if (e < rest.length) out.push({ ...rest[e++], full: false });
  }
  return out;
}

const KEY = (key: string) => `window.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', code: '${key}', bubbles: true }))`;

/** Song select: search for the song, focus it (its preview starts), then Enter. Returns ms Enter → playing. */
async function startFromSelect(L: Launched, p: Pick): Promise<{ playingMs: number; via: string; mode: string }> {
  const found = (await L.evaluate(`(async () => {
    const sel = window.ugApp.select; if (window.ugApp.current !== sel) return -2;
    sel.setQuery(${JSON.stringify(p.title)});
    const t0 = performance.now();
    while (performance.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 50));
      const l = sel.list; if (!l || !l.loaded || l.query.q !== ${JSON.stringify(p.title.trim())}) continue;
      const i = await l.indexOf(${JSON.stringify(p.id)}, 0, 200);
      // Selected in the list: the game starts on the search field, where ↓ goes into the
      // list (onto the selected song) and Enter only does that.
      if (i >= 0) { sel.setFocus(i); if (sel.zone !== 'grid') ${KEY("ArrowDown")}; return sel.zone === 'grid' && sel.focusIndex === i ? i : -4; }
      return -1;
    }
    return -3; })()`)) as number;
  await sleep(1500); // the preview's 450 ms debounce, then it plays a little
  const via = found >= 0 ? "song select" : "ugApp.sing";
  const r = (await L.evaluate(`(async () => {
    const t0 = performance.now();
    ${found >= 0 ? KEY("Enter") : `window.ugApp.sing(${JSON.stringify(p.id)})`};
    while (performance.now() - t0 < 30000) {
      const s = window.ugApp.current;
      if (s && s.state === 'parts') ${KEY("Enter")};
      if (s && s.state === 'playing') return { playingMs: performance.now() - t0, mode: s.audioStart ? s.audioStart.mode : '?' };
      if (s && s.state === 'error') return { playingMs: NaN, mode: 'error' };
      await new Promise((r) => setTimeout(r, 5));
    }
    return { playingMs: NaN, mode: 'timeout' }; })()`)) as { playingMs: number; mode: string };
  return { ...r, via };
}

const QUALITY = "(() => { const q = document.querySelector('.sing-bg video')?.getVideoPlaybackQuality(); return q ? [q.droppedVideoFrames, q.totalVideoFrames] : [0, 0]; })()";

async function frameRecorder(L: Launched): Promise<void> {
  await L.evaluate(`(() => {
    const run = window.__soakRun = (window.__soakRun || 0) + 1; window.__soakFt = []; let last = 0;
    (function f(t) { if (window.__soakRun !== run) return; if (last) window.__soakFt.push(t - last); last = t; requestAnimationFrame(f); })(performance.now());
  })()`);
}

/** Plays the song to its end (excerpt: 30 s, then from 30 s before the end); returns at the results screen. */
async function playToEnd(L: Launched, p: Pick): Promise<{ ft: number[]; dropped: number; total: number; resultsMs: number }> {
  await frameRecorder(L);
  const q0 = (await L.evaluate(QUALITY)) as [number, number];
  let q1: [number, number] = q0;
  if (!p.full) {
    await sleep(EXCERPT_S * 1000);
    q1 = (await L.evaluate(QUALITY)) as [number, number];
    await L.evaluate(`(async () => { const s = window.ugApp.current; await s.engine.complete;
      return s.engine.seek(Math.min(s.engine.durationMs, s.endMs) - ${EXCERPT_S * 1000}); })()`);
  }
  // The end: the results screen.
  const t0 = Date.now();
  const limit = (p.full ? p.lenMs + 120_000 : EXCERPT_S * 1000 + 60_000) + 30_000;
  let qEnd: [number, number] = [0, 0];
  for (;;) {
    const st = (await L.evaluate(`(() => { const s = window.ugApp.current; return document.querySelector('.screen.results') ? 'results' : s && s.state; })()`).catch(() => null)) as string | null;
    if (st === "results") break;
    if (st === "playing") qEnd = (await L.evaluate(QUALITY)) as [number, number];
    if (Date.now() - t0 > limit) throw new Error(`song ${p.id} did not end (state ${st})`);
    await sleep(500);
  }
  const resultsAt = Date.now();
  const ft = (await L.evaluate("(() => { window.__soakRun++; return window.__soakFt.slice(1); })()")) as number[];
  // Video frames: up to the jump, plus after it (the counters restart with the seek only for dropped frames' context).
  const dropped = p.full ? qEnd[0] - q0[0] : q1[0] - q0[0] + Math.max(0, qEnd[0] - q1[0]);
  const total = p.full ? qEnd[1] - q0[1] : q1[1] - q0[1] + Math.max(0, qEnd[1] - q1[1]);
  return { ft, dropped, total, resultsMs: resultsAt - t0 };
}

async function backFromResults(L: Launched): Promise<number> {
  await sleep(4000); // the reveal and the results music
  const t = Date.now();
  await L.evaluate(KEY("Enter"));
  await waitFor(L, "window.ugApp.current === window.ugApp.select && !!document.querySelector('.tile[data-id]:not([data-id=\"\"])')", 15_000, 25);
  return Date.now() - t;
}

// ----------------------------------------------------------------------------------- report

interface Row {
  i: number;
  id: string;
  full: boolean;
  lenS: number;
  via: string;
  mode: string;
  playingMs: number;
  frames: string;
  over25: number;
  dropped: number;
  totalFrames: number;
  cpu: Record<string, number>;
  backMs: number;
  snap: Snapshot;
  elapsedMin: number;
}

/** Least-squares slope (per song) of ys over xs. */
function slope(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return NaN;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return num / den;
}

function svg(series: { name: string; color: string; ys: number[] }[], base: number[]): string {
  const W = 640;
  const H = 300;
  const m = { l: 48, r: 120, t: 16, b: 36 };
  const n = Math.max(...series.map((s) => s.ys.length));
  const all = series.flatMap((s) => s.ys).filter(Number.isFinite);
  const max = Math.ceil(Math.max(...all, ...base) / 100) * 100;
  const x = (i: number) => m.l + (i / Math.max(1, n - 1)) * (W - m.l - m.r);
  const y = (v: number) => H - m.b - (v / max) * (H - m.t - m.b);
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="sans-serif" font-size="11">`,
    `<rect width="${W}" height="${H}" fill="#fff"/>`,
  ];
  for (let v = 0; v <= max; v += max / 5) {
    out.push(`<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e5e5"/>`);
    out.push(`<text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end" fill="#555">${v.toFixed(0)}</text>`);
  }
  for (let i = 0; i < n; i += 5) out.push(`<text x="${x(i)}" y="${H - m.b + 16}" text-anchor="middle" fill="#555">${i}</text>`);
  out.push(`<text x="${(m.l + W - m.r) / 2}" y="${H - 4}" text-anchor="middle" fill="#333">songs played</text>`);
  out.push(`<text x="12" y="${(H - m.b) / 2}" transform="rotate(-90 12 ${(H - m.b) / 2})" text-anchor="middle" fill="#333">MiB</text>`);
  series.forEach((s, k) => {
    const pts = s.ys.map((v, i) => (Number.isFinite(v) ? `${x(i).toFixed(1)},${y(v).toFixed(1)}` : "")).filter(Boolean);
    out.push(`<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${pts.join(" ")}"/>`);
    const last = s.ys[s.ys.length - 1];
    out.push(`<text x="${W - m.r + 8}" y="${y(last) + 4 + k * 0}" fill="${s.color}">${s.name}</text>`);
  });
  out.push("</svg>");
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------------------------- main

async function main(): Promise<void> {
  const work = mkdtempSync(path.join(os.tmpdir(), "ug-soak-"));
  const dataDir = path.join(work, "data");
  mkdirSync(dataDir);
  const L = await launchRaw({ library: LIB, dataDir, fakeMic: true });
  const rows: Row[] = [];
  const t0 = Date.now();
  try {
    await waitFor(L, "performance.getEntriesByName('ug:grid').length", 60_000);
    await waitFor(L, "fetch('/api/v1/scan').then((r) => r.json()).then((s) => !s.running && !!s.last)", 600_000, 500);
    await sleep(3000);
    // Four players on the two channels of the fake microphone, effects on (as at a party).
    await L.evaluate(`(async () => { const w = window; await w.ugMics().openAll(); w.ugSettings.update({ players: 4, micsConfigured: true, effects: 'full' });
      const L = 'local:Fake Default Audio Input#L', R = 'local:Fake Default Audio Input#R';
      [['Ann', L], ['Ben', R], ['Cleo', L], ['Dan', R]].forEach(([name, mic], i) => w.ugSettings.updateSlot(i, { name, mic, difficulty: 'medium' }));
      await w.ugMics().openAssigned(); })()`);
    await L.evaluate(`(() => { window.__soakErrors = []; const add = (e) => window.__soakErrors.push(String(e.message || e.reason || e));
      addEventListener('error', add); addEventListener('unhandledrejection', add); })()`);
    const picks = await pickSongs(L);
    console.log(`${loadNote()}; ${picks.length} songs, ${picks.filter((p) => p.full).length} full`);
    const s0 = await snapshot(L);
    const fmt = (s: Snapshot) =>
      `renderer rss/pss/private ${s.renderer.rss.toFixed(0)}/${s.renderer.pss.toFixed(0)}/${s.renderer.priv.toFixed(0)} · GPU ${s.gpu.rss.toFixed(0)} · server ${s.serverRss.toFixed(0)} · heap ${s.heapMiB.toFixed(1)} · nodes ${s.dom.nodes} · buffers ${s.objects.AudioBuffer ?? "–"} (${(s.objects.AudioBufferMiB ?? NaN).toFixed(0)} MiB) · videos ${s.objects.HTMLVideoElement ?? "–"} · fds ${s.fds.renderer}/${s.fds.gpu}/${s.fds.server} · underruns ${s.underrun.events} · page errors ${s.pageErrors.length}`;
    console.log(`  0 select: ${fmt(s0)}`);
    rows.push({ i: 0, id: "", full: false, lenS: 0, via: "", mode: "", playingMs: NaN, frames: "", over25: 0, dropped: 0, totalFrames: 0, cpu: {}, backMs: NaN, snap: s0, elapsedMin: 0 });
    for (let i = 0; i < picks.length; i++) {
      const p = picks[i];
      const start = await startFromSelect(L, p);
      if (!Number.isFinite(start.playingMs)) {
        console.log(`  ${i + 1}: did not start (${start.mode}); back to song select`);
        await L.evaluate("window.ugApp.show(window.ugApp.select)");
        await sleep(1000);
        continue;
      }
      const c0 = cpuTimes(L);
      const play = await playToEnd(L, p);
      const cpu = cpuPercent(c0, cpuTimes(L));
      const backMs = await backFromResults(L);
      await sleep(2000);
      const snap = await snapshot(L);
      const row: Row = {
        i: i + 1,
        id: p.id,
        full: p.full,
        lenS: p.lenMs / 1000,
        via: start.via,
        mode: start.mode,
        playingMs: start.playingMs,
        frames: pcts(play.ft),
        over25: play.ft.filter((x) => x > 25).length,
        dropped: play.dropped,
        totalFrames: play.total,
        cpu,
        backMs,
        snap,
        elapsedMin: (Date.now() - t0) / 60_000,
      };
      rows.push(row);
      writeFileSync(path.join(OUT, "soak.json"), JSON.stringify(rows, null, 1));
      console.log(
        `  ${i + 1} ${p.full ? "full" : "part"} ${row.lenS.toFixed(0)} s, start ${start.playingMs.toFixed(0)} ms (${start.mode}, ${start.via}), frames ${row.frames} (>25 ms: ${row.over25}), video dropped ${play.dropped}/${play.total}: ${fmt(snap)}`,
      );
    }
  } finally {
    await L.close();
    rmSync(work, { recursive: true, force: true });
  }

  // Table, fit and chart.
  const songs = rows.filter((r) => r.i > 0);
  const md: string[] = [`# Soak ${new Date().toISOString()}`, "", `${loadNote()}; ${songs.length} songs (${songs.filter((r) => r.full).length} full), 4 players, video`, ""];
  md.push(
    "| # | play | start ms | frame ms p50/p95/p99/max | >25 ms | video dropped | renderer RSS / PSS / private MiB | GPU RSS / private | audio svc RSS | browser RSS | server RSS | JS heap | DOM nodes / listeners | AudioBuffers (MiB) | video / audio / canvas / img elements | fds renderer / GPU / server | underruns |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const r of rows) {
    const s = r.snap;
    const o = s.objects;
    md.push(
      `| ${r.i} | ${r.i ? `${r.full ? "full" : "part"} ${r.lenS.toFixed(0)} s` : "select"} | ${Number.isFinite(r.playingMs) ? r.playingMs.toFixed(0) : "–"} | ${r.frames || "–"} | ${r.i ? r.over25 : "–"} | ${r.i ? `${r.dropped}/${r.totalFrames}` : "–"} | ${s.renderer.rss.toFixed(0)} / ${s.renderer.pss.toFixed(0)} / ${s.renderer.priv.toFixed(0)} | ${s.gpu.rss.toFixed(0)} / ${s.gpu.priv.toFixed(0)} | ${s.audio.rss.toFixed(0)} | ${s.browser.rss.toFixed(0)} | ${s.serverRss.toFixed(0)} | ${s.heapMiB.toFixed(1)} | ${s.dom.nodes} / ${s.dom.jsEventListeners} | ${o.AudioBuffer ?? "–"} (${(o.AudioBufferMiB ?? NaN).toFixed(1)}) | ${o.HTMLVideoElement ?? "–"} / ${o.HTMLAudioElement ?? "–"} / ${o.HTMLCanvasElement ?? "–"} / ${o.HTMLImageElement ?? "–"} | ${s.fds.renderer} / ${s.fds.gpu} / ${s.fds.server} | ${s.underrun.events} |`,
    );
  }
  const xs = songs.map((r) => r.i);
  const fit = (key: (s: Snapshot) => number, from = 0, to = Infinity) => {
    const sel = songs.filter((r) => r.i > from && r.i <= to);
    return slope(
      sel.map((r) => r.i),
      sel.map((r) => key(r.snap)),
    );
  };
  const half = Math.floor(songs.length / 2);
  md.push("", "| series | slope MiB/song, all | first half | second half | last 10 |", "| --- | --- | --- | --- | --- |");
  const series: [string, (s: Snapshot) => number][] = [
    ["renderer private", (s) => s.renderer.priv],
    ["renderer RSS", (s) => s.renderer.rss],
    ["GPU private", (s) => s.gpu.priv],
    ["browser RSS", (s) => s.browser.rss],
    ["server RSS", (s) => s.serverRss],
    ["JS heap", (s) => s.heapMiB],
  ];
  for (const [name, k] of series) {
    md.push(`| ${name} | ${fit(k).toFixed(2)} | ${fit(k, 0, half).toFixed(2)} | ${fit(k, half).toFixed(2)} | ${fit(k, songs.length - 10).toFixed(2)} |`);
  }
  const starts = songs.map((r) => r.playingMs).filter(Number.isFinite);
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
  md.push("", `Song start (Enter → playing) first 10 / last 10: ${med(starts.slice(0, 10))?.toFixed(0)} / ${med(starts.slice(-10))?.toFixed(0)} ms (medians)`);
  writeFileSync(path.join(OUT, "soak.md"), md.join("\n") + "\n");
  writeFileSync(
    path.join(OUT, "soak-memory.svg"),
    svg(
      [
        { name: "renderer RSS", color: "#3b6fd4", ys: rows.map((r) => r.snap.renderer.rss) },
        { name: "renderer private", color: "#8a3bd4", ys: rows.map((r) => r.snap.renderer.priv) },
        { name: "GPU RSS", color: "#d4823b", ys: rows.map((r) => r.snap.gpu.rss) },
        { name: "server RSS", color: "#3ba05a", ys: rows.map((r) => r.snap.serverRss) },
      ],
      [0],
    ),
  );
  console.log(md.join("\n"));
  console.log(`\nwritten to ${OUT} (${xs.length} songs)`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
