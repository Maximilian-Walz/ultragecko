/**
 * Performance harness: measures the server, start-up, song select, starting and playing
 * songs, memory across songs, background behaviour, phone relay and build artefacts, and
 * prints Markdown tables (also written to --out). See docs/performance.md.
 *
 *   node e2e/perf.mts --library DIR [--runs 3] [--only server,phones,start,select,song,songs,background,build]
 *       [--cold] [--seed DIR] [--out DIR]
 *   (pnpm perf --library DIR …)
 *
 * --cold drops the page cache of the library's files before first-scan runs (Linux,
 * posix_fadvise via python3; no root needed). Needs the built server, UI and shell (pnpm build).
 *
 * Runs on an "existing index" start from a settled data dir: the library indexed, every audio
 * file's loudness measured and every cover thumbnail made, as after a game that has been
 * running for a while, so no background pass competes with what is measured. Preparing it
 * takes a full loudness pass (minutes for a big library); --seed DIR keeps it in DIR and
 * reuses it on later runs (it is brought up to date first: a quick check when nothing
 * changed). Start-up is also measured with that index and an empty thumbnail cache (a
 * first start after updating, or a cleared cache).
 * Song names never appear in the output: songs are picked by length and video and labelled
 * generically; ids go to the JSON file only.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import tls from "node:tls";
import zlib from "node:zlib";
import { holdKey } from "./hold-scroll.mts";
import {
  fileSize,
  have,
  launch,
  loadNote,
  mb,
  median,
  NetLog,
  netSummary,
  pcts,
  procCpuMs,
  procMem,
  procSnapshot,
  cpuTimes,
  cpuPercent,
  quantile,
  Report,
  ROOT,
  runs,
  sleep,
  waitFor,
  type Launched,
} from "./perf-lib.mts";

function opt(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const library = opt("library");
if (!library) {
  console.error("usage: node e2e/perf.mts --library DIR [--runs N] [--only sections] [--cold] [--out DIR]");
  process.exit(2);
}
const LIB = path.resolve(library);
const RUNS = Number(opt("runs", "3"));
const ALL = ["build", "server", "phones", "start", "select", "song", "songs", "background"];
const only = (opt("only") ?? ALL.join(",")).split(",");
const COLD = flag("cold");
const SEED = opt("seed");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.resolve(opt("out", path.join(ROOT, "testdata/generated/perf", stamp))!);
const WORK = mkdtempSync(path.join(os.tmpdir(), "ug-perf-"));
const BIN = path.join(ROOT, "target/release/ultragecko");
mkdirSync(OUT, { recursive: true });

const report = new Report();
const songIds: Record<string, string> = {};

// ------------------------------------------------------------------------- server helpers

interface Srv {
  child: ChildProcess;
  pid: number;
  http: string;
  httpsPort: number;
  readyMs: number;
  spawnedAt: number;
  stop(): Promise<void>;
}

async function startServer(dataDir: string, extra: string[] = []): Promise<Srv> {
  const t0 = performance.now();
  const child = spawn(
    BIN,
    ["serve", "--http-port", "0", "--https-port", "0", "--exit-on-stdin-close", "--data-dir", dataDir, "--library", LIB, ...extra],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const info = await new Promise<{ http_url: string; https_port: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server not ready in 30 s")), 30_000);
    readline.createInterface({ input: child.stdout! }).on("line", (l) => {
      if (l.startsWith("ULTRAGECKO_READY ")) {
        clearTimeout(timer);
        resolve(JSON.parse(l.slice(17)));
      }
    });
    child.once("exit", () => reject(new Error("server exited")));
  });
  const readyMs = performance.now() - t0;
  return {
    child,
    pid: child.pid!,
    http: info.http_url.replace(/\/$/, ""),
    httpsPort: info.https_port,
    readyMs,
    spawnedAt: t0,
    async stop() {
      child.stdin?.end();
      for (let i = 0; i < 50 && child.exitCode === null && child.signalCode === null; i++) await sleep(50);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    },
  };
}

interface ScanStatus {
  running: boolean;
  last: ScanReport | null;
  loudness: { running: boolean; total: number; done: number };
  /** Not in 0.1.0 servers. */
  thumbnails?: { running: boolean; total: number; done: number };
}

interface ScanReport {
  duration_ms: number;
  walk_ms: number;
  parse_ms: number;
  write_ms?: number;
  probe_ms?: number;
  parsed: number;
}

async function waitScan(base: string): Promise<{ doneAt: number; last: ScanReport }> {
  for (;;) {
    const st = (await (await fetch(`${base}/api/v1/scan`)).json()) as { running: boolean; last: ScanReport | null };
    if (!st.running && st.last) return { doneAt: performance.now(), last: st.last };
    await sleep(10);
  }
}

function evictLibraryCache(): void {
  execFileSync(
    "python3",
    [
      "-I",
      "-c",
      "import os,sys\nfor d,_,fs in os.walk(sys.argv[1],followlinks=True):\n for f in fs:\n  try:\n   fd=os.open(os.path.join(d,f),os.O_RDONLY);os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED);os.close(fd)\n  except OSError: pass",
      LIB,
    ],
    { stdio: "inherit" },
  );
}

let indexDir = "";
/**
 * A settled data dir (see the header): indexed with `ultragecko scan`, then served until the
 * scan, the loudness pass and the thumbnail pass that follow it are done. Made once per run,
 * or kept in --seed.
 */
async function indexedDataDir(): Promise<string> {
  if (indexDir) return indexDir;
  const dir = SEED ? path.resolve(SEED) : path.join(WORK, "indexed");
  if (!existsSync(path.join(dir, "index"))) execFileSync(BIN, ["scan", "--library", LIB, "--data-dir", dir], { stdio: "ignore" });
  const t0 = performance.now();
  const s = await startServer(dir);
  try {
    let shown = t0;
    for (let idleSince = 0; ; await sleep(250)) {
      const st = (await (await fetch(`${s.http}/api/v1/scan`)).json()) as ScanStatus;
      // (Servers before 0.2.0 do not report the thumbnail pass: only the loudness pass is waited for.)
      const busy = st.running || !st.last || st.loudness.running || !!st.thumbnails?.running;
      const now = performance.now();
      if (busy) idleSince = 0;
      else if (!idleSince) idleSince = now;
      // Idle for 2 s (the passes start right after the scan; nothing is left to start then).
      else if (now - idleSince > 2000) break;
      if (busy && now - shown > 15_000) {
        console.log(`  preparing the data dir: loudness ${st.loudness.done}/${st.loudness.total}, thumbnails ${st.thumbnails?.done ?? "?"}/${st.thumbnails?.total ?? "?"}`);
        shown = now;
      }
    }
  } finally {
    await s.stop();
  }
  console.log(`  data dir settled in ${((performance.now() - t0) / 1000).toFixed(1)} s${SEED ? ` (kept in ${dir})` : ""}`);
  indexDir = dir;
  return dir;
}
/** A copy of the settled data dir; `thumbnails: false` empties its cover thumbnail cache. */
async function copyOfIndexed(opts: { thumbnails?: boolean } = {}): Promise<string> {
  const d = mkdtempSync(path.join(WORK, "data-"));
  cpSync(await indexedDataDir(), d, { recursive: true });
  if (opts.thumbnails === false) rmSync(path.join(d, "cache", "covers"), { recursive: true, force: true });
  return d;
}

async function timed(fn: () => Promise<unknown>): Promise<number> {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

// ------------------------------------------------------------------------------- sections

async function sectionBuild(): Promise<void> {
  report.h("Build artefacts");
  const dirs = { "game UI (web/app/dist)": path.join(ROOT, "web/app/dist"), "phone page (web/mic/dist)": path.join(ROOT, "web/mic/dist") };
  const rows: (string | number)[][] = [];
  for (const [label, dir] of Object.entries(dirs)) {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(p);
      }
    };
    walk(dir);
    const kinds: Record<string, { n: number; bytes: number; gz: number; br: number }> = {};
    for (const f of files) {
      const ext = path.extname(f).slice(1) || "other";
      const k = /woff2?|ttf/.test(ext) ? "fonts" : ext;
      const buf = (await import("node:fs")).readFileSync(f);
      const e = (kinds[k] ??= { n: 0, bytes: 0, gz: 0, br: 0 });
      e.n++;
      e.bytes += buf.length;
      e.gz += zlib.gzipSync(buf, { level: 6 }).length;
      e.br += zlib.brotliCompressSync(buf).length;
    }
    for (const [k, e] of Object.entries(kinds).sort((a, b) => b[1].bytes - a[1].bytes)) {
      rows.push([label, k, e.n, (e.bytes / 1024).toFixed(0), (e.gz / 1024).toFixed(0), (e.br / 1024).toFixed(0)]);
    }
  }
  report.table(["bundle", "kind", "files", "KiB", "gzip KiB", "brotli KiB"], rows);
  report.table(
    ["binary", "MiB"],
    [
      ["target/release/ultragecko", mb(fileSize(BIN))],
      ["target/release/ultragecko (stripped copy)", mb(strippedSize(BIN))],
    ],
  );
}

function strippedSize(bin: string): number {
  if (!have("strip")) return NaN;
  const tmp = path.join(WORK, "stripped");
  cpSync(bin, tmp);
  execFileSync("strip", [tmp]);
  return statSync(tmp).size;
}

async function sectionServer(): Promise<void> {
  report.h("Server: start and scan");
  report.note(`${loadNote()}; index on ${os.tmpdir()}${COLD ? "; page cache of the library dropped before each first scan" : ""}`);
  const rows: (string | number)[][] = [];
  for (const mode of ["existing index", "no index (first scan)"] as const) {
    const ready: number[] = [];
    const scanDone: number[] = [];
    const walk: number[] = [];
    const parse: number[] = [];
    const write: number[] = [];
    const probe: number[] = [];
    const cores: number[] = [];
    const peak: number[] = [];
    const idle: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const dataDir = mode === "existing index" ? await copyOfIndexed() : mkdtempSync(path.join(WORK, "fresh-"));
      if (mode !== "existing index" && COLD) evictLibraryCache();
      const s = await startServer(dataDir);
      const { doneAt, last } = await waitScan(s.http);
      const cpu = procCpuMs(s.pid);
      ready.push(s.readyMs);
      scanDone.push(doneAt - s.spawnedAt);
      walk.push(last.walk_ms);
      parse.push(last.parse_ms);
      write.push(last.write_ms ?? NaN);
      probe.push(last.probe_ms ?? NaN);
      cores.push(cpu / (doneAt - s.spawnedAt));
      peak.push(procMem(s.pid).hwmKb / 1024);
      await sleep(1500);
      idle.push(procMem(s.pid).rssKb / 1024);
      await s.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
    rows.push([mode, runs(ready), runs(scanDone), runs(walk), runs(parse), runs(write), runs(probe), runs(cores, 2), runs(peak, 1), runs(idle, 1)]);
  }
  report.table(
    ["", "READY line ms", "scan done ms (from spawn)", "walk ms", "read+parse ms", "DB write ms", "audio probe ms", "CPU cores (avg)", "peak RSS MiB", "idle RSS MiB"],
    rows,
  );

  // API latency on a complete index.
  const s = await startServer(await copyOfIndexed());
  await waitScan(s.http);
  const all: { id: string; has_video: boolean; has_cover: boolean }[] = [];
  for (let off = 0; ; off += 500) {
    const p = (await (await fetch(`${s.http}/api/v1/songs?limit=500&offset=${off}`)).json()) as { items: typeof all; total: number };
    all.push(...p.items);
    if (all.length >= p.total) break;
  }
  const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
  const words = ["a", "lo", "love", "the", "you", "night", "ich", "de", "ma", "love you", "sh", "time"];
  const covers = all.filter((x) => x.has_cover);
  const etags = new Map<string, string>();
  for (const c of covers.slice(0, 200)) {
    const res = await fetch(`${s.http}/api/v1/songs/${c.id}/cover`);
    await res.arrayBuffer();
    etags.set(c.id, res.headers.get("etag") ?? "");
  }
  const endpoints: [string, () => Promise<unknown>][] = [
    ["list page (120, artist)", () => get(`${s.http}/api/v1/songs?sort=artist&limit=120&offset=${120 * Math.floor(Math.random() * 11)}`)],
    ["list page (120, year)", () => get(`${s.http}/api/v1/songs?sort=year&limit=120&offset=${120 * Math.floor(Math.random() * 11)}`)],
    ["list page (120, added desc)", () => get(`${s.http}/api/v1/songs?sort=added&order=desc&limit=120`)],
    ["search (q, 120)", () => get(`${s.http}/api/v1/songs?q=${encodeURIComponent(pick(words))}&limit=120`)],
    ["song detail (with chart)", () => get(`${s.http}/api/v1/songs/${pick(all).id}`)],
    ["cover (full file)", () => get(`${s.http}/api/v1/songs/${pick(covers).id}/cover`)],
    [
      "cover revalidation (304)",
      () => {
        const id = pick([...etags.keys()]);
        return get(`${s.http}/api/v1/songs/${id}/cover`, { "if-none-match": etags.get(id)! });
      },
    ],
    ["origins", () => get(`${s.http}/api/v1/origins`)],
    ["stats", () => get(`${s.http}/api/v1/stats`)],
    ["highscores (top 3)", () => get(`${s.http}/api/v1/highscores?song_id=${pick(all).id}&artist=a&title=b&limit=3`)],
  ];
  const apiRows: (string | number)[][] = [];
  for (const [label, fn] of endpoints) {
    for (let i = 0; i < 5; i++) await fn(); // warm-up
    const seq: number[] = [];
    for (let i = 0; i < 100; i++) seq.push(await timed(fn));
    const conc: number[] = [];
    const t = performance.now();
    await Promise.all(
      Array.from({ length: 16 }, async () => {
        for (let i = 0; i < 20; i++) conc.push(await timed(fn));
      }),
    );
    const wall = performance.now() - t;
    apiRows.push([label, quantile(seq, 0.5).toFixed(2), quantile(seq, 0.95).toFixed(2), quantile(conc, 0.5).toFixed(2), quantile(conc, 0.95).toFixed(2), ((320 / wall) * 1000).toFixed(0)]);
  }
  report.h("Server: API latency (complete index, loopback, keep-alive)");
  report.note(loadNote());
  report.table(["request", "seq p50 ms", "seq p95 ms", "16 concurrent p50 ms", "16 concurrent p95 ms", "req/s (16 concurrent)"], apiRows);

  // File serving: the largest video, whole and in 1 MiB ranges.
  let biggest = { id: "", len: 0 };
  for (const x of all.filter((x) => x.has_video)) {
    const res = await fetch(`${s.http}/api/v1/songs/${x.id}/video`, { method: "HEAD" });
    const len = Number(res.headers.get("content-length"));
    if (len > biggest.len) biggest = { id: x.id, len };
  }
  songIds.biggestVideo = biggest.id;
  const full: number[] = [];
  for (let i = 0; i < 3; i++) full.push(await timed(() => get(`${s.http}/api/v1/songs/${biggest.id}/video`)));
  const ranges: number[] = [];
  for (let i = 0; i < 50; i++) {
    const a = Math.floor(Math.random() * (biggest.len - 1048576));
    ranges.push(await timed(() => get(`${s.http}/api/v1/songs/${biggest.id}/video`, { range: `bytes=${a}-${a + 1048575}` })));
  }
  report.h("Server: file serving (largest video)");
  report.table(
    ["file", "whole file MB/s (3 runs, 1st may be cold)", "1 MiB range p50 / p95 ms"],
    [[`${mb(biggest.len, 0)} MiB video`, full.map((ms) => ((biggest.len / 1048576 / ms) * 1000).toFixed(0)).join(", "), `${quantile(ranges, 0.5).toFixed(2)} / ${quantile(ranges, 0.95).toFixed(2)}`]],
  );
  await s.stop();
}

async function get(url: string, headers: Record<string, string> = {}): Promise<number> {
  const res = await fetch(url, { headers });
  const buf = await res.arrayBuffer();
  if (res.status >= 400) throw new Error(`${url}: ${res.status}`);
  return buf.byteLength;
}

// -------------------------------------------------------------------------------- phones

interface FakePhone {
  ws: WebSocket;
  sent: number;
  stop(): void;
}

/** Send time (performance.now()) of each batch, by the first frame's t_host_ms (for relay latency). */
const sentAt = new Map<number, number>();

/** A phone: hello, then 5 pitch frames every 50 ms (100 frames/s), like web/mic. */
function fakePhone(url: string, i: number, onWelcome?: () => void): Promise<FakePhone> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const ph: FakePhone = { ws, sent: 0, stop: () => {} };
    let offset = 0;
    ws.onerror = () => reject(new Error(`phone ${i}: socket error`));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.type !== "welcome") return;
      offset = m.host_time_ms - performance.now();
      onWelcome?.();
      ws.send(JSON.stringify({ type: "hello", name: `perf ${i}`, user_agent: "perf", sample_rate: 48000, device_id: `perf${String(i).padStart(20, "0")}` }));
      let k = 0;
      const timer = setInterval(() => {
        const now = performance.now() + offset;
        const frames = Array.from({ length: 5 }, (_, j) => ({ t_host_ms: now - 40 + j * 10, midi: 60 + (k % 12), level: 0.1 }));
        k++;
        sentAt.set(frames[0].t_host_ms, performance.now());
        if (sentAt.size > 5000) sentAt.delete(sentAt.keys().next().value!);
        ws.send(JSON.stringify({ type: "frames", frames }));
        ph.sent += 5;
        if (k % 100 === 0) ws.send(JSON.stringify({ type: "ping", id: k, t0: performance.now() }));
      }, 50);
      ph.stop = () => {
        clearInterval(timer);
        ws.close();
      };
      resolve(ph);
    };
  });
}

async function sectionPhones(): Promise<void> {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // the server's self-signed certificate
  report.h("Phone relay (simulated phones, 100 frames/s each, loopback)");
  report.note(loadNote());
  const s = await startServer(await copyOfIndexed());
  await waitScan(s.http);
  // TLS handshake and connect → welcome.
  const hs: number[] = [];
  for (let i = 0; i < 20; i++) {
    hs.push(
      await new Promise<number>((resolve, reject) => {
        const t = performance.now();
        const sock = tls.connect({ host: "127.0.0.1", port: s.httpsPort, rejectUnauthorized: false }, () => {
          resolve(performance.now() - t);
          sock.end();
        });
        sock.on("error", reject);
      }),
    );
  }
  const welcome: number[] = [];
  for (let i = 0; i < 10; i++) {
    const t = performance.now();
    let w = 0;
    const ph = await fakePhone(`wss://127.0.0.1:${s.httpsPort}/ws/mic`, 100 + i, () => (w = performance.now() - t));
    welcome.push(w);
    ph.stop();
  }
  report.table(
    ["step", "p50 ms", "p95 ms"],
    [
      ["TLS handshake (new connection)", quantile(hs, 0.5).toFixed(2), quantile(hs, 0.95).toFixed(2)],
      ["wss connect → welcome", quantile(welcome, 0.5).toFixed(2), quantile(welcome, 0.95).toFixed(2)],
    ],
  );
  const rows: (string | number)[][] = [];
  for (const n of [0, 1, 4, 8]) {
    const host = new WebSocket(`${s.http.replace("http", "ws")}/ws/host`);
    await new Promise((r) => (host.onopen = r));
    const lat: number[] = [];
    let got = 0;
    host.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.type !== "mic_frames") return;
      got += m.frames.length;
      // Phones and host live in this process: send → receive on one clock.
      const t = sentAt.get(m.frames[0].t_host_ms);
      if (t !== undefined) lat.push(performance.now() - t);
    };
    const phones = await Promise.all(Array.from({ length: n }, (_, i) => fakePhone(`wss://127.0.0.1:${s.httpsPort}/ws/mic`, i)));
    await sleep(1000);
    lat.length = 0;
    got = 0;
    const sent0 = phones.reduce((a, p) => a + p.sent, 0);
    const c0 = procCpuMs(s.pid);
    const t0 = performance.now();
    await sleep(10_000);
    const cpu = ((procCpuMs(s.pid) - c0) / (performance.now() - t0)) * 100;
    const sent = phones.reduce((a, p) => a + p.sent, 0) - sent0;
    for (const p of phones) p.stop();
    host.close();
    rows.push([n, cpu.toFixed(2), n ? (cpu / n).toFixed(2) : "–", `${got}/${sent}`, lat.length ? pcts(lat, 2) : "–", (procMem(s.pid).rssKb / 1024).toFixed(1)]);
    await sleep(500);
  }
  report.table(["phones", "server CPU %", "CPU % per phone", "frames at host / sent (10 s)", "relay latency ms p50/p95/p99/max", "server RSS MiB"], rows);
  await s.stop();
}

// ------------------------------------------------------------------------- electron: start

interface Startup {
  launchToMain: number;
  serverSpawn: number;
  serverReady: number;
  windowCreated: number;
  readyToShow: number;
  didFinishLoad: number;
  fcp: number;
  main: number;
  grid: number;
  covers: number;
  scanDone: number;
}

/** Renderer expression: ms (renderer clock) when every cover in view has loaded, else 0. */
const COVERS_IN_VIEW = `(() => {
  const sc = document.querySelector('.grid-scroller'); if (!sc) return 0;
  const r = sc.getBoundingClientRect();
  const imgs = [...document.querySelectorAll('.tile-art img')].filter((i) => { const b = i.getBoundingClientRect(); return b.bottom > r.top && b.top < r.bottom; });
  if (!imgs.length || !imgs.every((i) => i.complete)) return 0;
  return performance.now();
})()`;

async function measureStartup(L: Launched, fresh: boolean): Promise<Startup> {
  const { app, page } = L;
  let scanDone = NaN;
  // Covers in view: polled (50 ms resolution) in renderer time.
  const covers = (await waitFor<number>(page, `performance.getEntriesByName('ug:grid').length ? ${COVERS_IN_VIEW} : 0`, 60_000, 25)) ?? NaN;
  if (fresh) {
    const st = (await page.evaluate("fetch('/api/v1/scan').then(r => r.json())")) as { last: { duration_ms: number } | null; started_at: number };
    scanDone = st.last ? st.last.duration_ms : NaN;
  }
  const main = (await app.evaluate(() => ({ origin: performance.timeOrigin, marks: (globalThis as { __ugStartup?: Record<string, number> }).__ugStartup ?? {} }))) as {
    origin: number;
    marks: Record<string, number>;
  };
  const r = (await page.evaluate(`({
    origin: performance.timeOrigin,
    fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? NaN,
    main: performance.getEntriesByName('ug:main')[0]?.startTime ?? NaN,
    grid: performance.getEntriesByName('ug:grid')[0]?.startTime ?? NaN,
  })`)) as { origin: number; fcp: number; main: number; grid: number };
  const shift = r.origin - main.origin; // renderer clock → main-process clock
  return {
    launchToMain: main.origin - L.t0,
    serverSpawn: main.marks.serverSpawn,
    serverReady: main.marks.serverReady,
    windowCreated: main.marks.windowCreated,
    readyToShow: main.marks.readyToShow,
    didFinishLoad: main.marks.didFinishLoad,
    fcp: r.fcp + shift,
    main: r.main + shift,
    grid: r.grid + shift,
    covers: covers + shift,
    scanDone,
  };
}

async function sectionStart(): Promise<void> {
  report.h("Start-up (Electron, 1920x1080 window, ms since the Electron main process started)");
  report.note(loadNote());
  const rows: (string | number)[][] = [];
  for (const [label, fresh, thumbnails] of [
    ["existing index", false, true],
    ["existing index, empty thumbnail cache", false, false],
    ["no index (first scan)", true, false],
  ] as const) {
    const all: Startup[] = [];
    for (let i = 0; i < RUNS; i++) {
      const dataDir = fresh ? mkdtempSync(path.join(WORK, "fresh-")) : await copyOfIndexed({ thumbnails });
      if (fresh && COLD) evictLibraryCache();
      const L = await launch({ library: LIB, dataDir });
      try {
        all.push(await measureStartup(L, fresh));
      } finally {
        await L.close();
        rmSync(dataDir, { recursive: true, force: true });
      }
    }
    const col = (k: keyof Startup) => runs(all.map((x) => x[k]));
    rows.push([
      label,
      col("launchToMain"),
      col("serverSpawn"),
      col("serverReady"),
      col("windowCreated"),
      col("didFinishLoad"),
      col("main"),
      col("grid"),
      col("covers"),
      fresh ? col("scanDone") : "–",
    ]);
  }
  report.table(
    ["", "exec → main", "server spawn", "server ready", "window created", "page loaded", "app main()", "grid with songs", "covers in view loaded", "scan duration"],
    rows,
  );
  report.note("The splash (wordmark) runs over the grid for 2.7 s with effects on and never blocks input.");
}

// ------------------------------------------------------------------------ electron: select

/** Installs a frame recorder and a long-task observer in the page. */
async function startFrames(L: Launched): Promise<void> {
  await L.page.evaluate(`(() => {
    const run = window.__ftRun = (window.__ftRun || 0) + 1; window.__ft = []; window.__lt = []; let last = 0;
    (function f(t) { if (window.__ftRun !== run) return; if (last) window.__ft.push(t - last); last = t; requestAnimationFrame(f); })(performance.now());
    if (!window.__ltObs) { window.__ltObs = new PerformanceObserver((l) => { for (const e of l.getEntries()) (window.__lt || []).push(e.duration); }); window.__ltObs.observe({ type: 'longtask' }); }
  })()`);
}
async function stopFrames(L: Launched): Promise<{ ft: number[]; lt: number[] }> {
  return (await L.page.evaluate("(() => { window.__ftRun++; return { ft: window.__ft.slice(1), lt: window.__lt }; })()")) as { ft: number[]; lt: number[] };
}

const IMG_STATS = `(() => {
  const imgs = [...document.querySelectorAll('img')].filter((i) => i.complete && i.naturalWidth);
  const px = imgs.reduce((a, i) => a + i.naturalWidth * i.naturalHeight, 0);
  const tile = document.querySelector('.tile-art');
  return { imgs: imgs.length, decodedMb: px * 4 / 1048576, tilePx: tile ? Math.round(tile.getBoundingClientRect().width * devicePixelRatio) : 0,
    natural: imgs.filter((i) => i.closest('.tile')).map((i) => i.naturalWidth), dom: document.getElementsByTagName('*').length };
})()`;

async function gcAndMemory(L: Launched): Promise<{ heapMb: number; nodes: number; listeners: number; mem: Record<string, number>; serverRssMb: number }> {
  await L.cdp.send("HeapProfiler.collectGarbage");
  await sleep(300);
  await L.cdp.send("HeapProfiler.collectGarbage");
  const heap = (await L.cdp.send("Runtime.getHeapUsage")) as { usedSize: number };
  const dom = (await L.cdp.send("Memory.getDOMCounters")) as { nodes: number; jsEventListeners: number };
  const snap = await procSnapshot(L.app, L.srvPid);
  return { heapMb: heap.usedSize / 1048576, nodes: dom.nodes, listeners: dom.jsEventListeners, mem: snap.mem, serverRssMb: snap.serverRssMb };
}

const memCols = (m: Record<string, number>) => `renderer ${(m.Tab ?? NaN).toFixed(0)} / GPU ${(m.GPU ?? NaN).toFixed(0)} / browser ${(m.Browser ?? NaN).toFixed(0)}`;

async function sectionSelect(): Promise<void> {
  report.h("Song select (1920x1080 window, existing index)");
  report.note(loadNote());
  const scroll: Record<string, { ft: number[]; lt: number[]; covers: string[]; detail: string[] }> = {};
  const misc: Record<string, number[]> = {};
  const add = (k: string, v: number) => (misc[k] ??= []).push(v);
  let imgFirst: { imgs: number; decodedMb: number; tilePx: number; natural: number[]; dom: number } | null = null;
  const memRows: (string | number)[][] = [];
  for (let run = 0; run < RUNS; run++) {
    const dataDir = await copyOfIndexed();
    const L = await launch({ library: LIB, dataDir });
    try {
      const net = await NetLog.attach(L.cdp);
      const { page } = L;
      await waitFor(page, `performance.getEntriesByName('ug:grid').length ? ${COVERS_IN_VIEW} : 0`, 60_000, 25);
      await sleep(3000); // splash over
      add("cover requests, first view", net.since(0, /\/cover(\?|$)/).length);
      add("cover MiB, first view", net.since(0, /\/cover(\?|$)/).reduce((a, e) => a + e.bytes, 0) / 1048576);
      imgFirst = (await page.evaluate(IMG_STATS)) as typeof imgFirst;
      add("decoded image MiB in DOM, first view", imgFirst!.decodedMb);
      // Decode cost per cover: createImageBitmap on the fetched file (no network), 20 covers.
      const dec = (await page.evaluate(`(async () => {
        const ids = window.ugApp.select.list ? Array.from({ length: 20 }, (_, i) => window.ugApp.select.list.get(i)).filter((s) => s && s.has_cover).map((s) => s.id) : [];
        const out = [];
        for (const id of ids) {
          const blob = await (await fetch('/api/v1/songs/' + id + '/cover')).blob();
          const t = performance.now(); const bm = await createImageBitmap(blob); const ms = performance.now() - t;
          out.push({ ms, bytes: blob.size, w: bm.width, h: bm.height }); bm.close();
        }
        return out;
      })()`)) as { ms: number; bytes: number; w: number; h: number }[];
      for (const d of dec) {
        add("cover decode ms (createImageBitmap)", d.ms);
        add("cover file KiB", d.bytes / 1024);
        add("cover width px", d.w);
      }
      const m0 = await gcAndMemory(L);
      memRows.push([`run ${run + 1}: first view`, m0.heapMb.toFixed(1), m0.nodes, memCols(m0.mem)]);

      const act = async (label: string, fn: () => Promise<void>) => {
        const mark = net.mark();
        await startFrames(L);
        await fn();
        const r = await stopFrames(L);
        const s = (scroll[label] ??= { ft: [], lt: [], covers: [], detail: [] });
        s.ft.push(...r.ft);
        s.lt.push(...r.lt);
        s.covers.push(netSummary(net.since(mark, /\/cover(\?|$)/)));
        s.detail.push(netSummary(net.since(mark, /\/api\/v1\/songs\/[0-9a-f]{24}$/)));
      };
      await act("hold ↓ 6 s", async () => {
        await holdKey(page, "ArrowDown", 6000);
        await sleep(1500);
      });
      await page.keyboard.press("Home");
      await sleep(1500);
      await act("PageDown ×20 (10/s)", async () => {
        for (let i = 0; i < 20; i++) {
          await page.keyboard.press("PageDown");
          await sleep(100);
        }
        await sleep(1500);
      });
      await page.keyboard.press("Home");
      await sleep(1500);
      await page.mouse.move(500, 500);
      await act("mouse wheel 3 s (400 px / 50 ms)", async () => {
        for (let i = 0; i < 60; i++) {
          await page.mouse.wheel(0, 400);
          await sleep(50);
        }
        await sleep(1500);
      });
      await act("mouse wheel back up (same distance)", async () => {
        for (let i = 0; i < 60; i++) {
          await page.mouse.wheel(0, -400);
          await sleep(50);
        }
        await sleep(1500);
      });
      // The whole list with PageDown, letting covers load on every screen.
      const pagesMark = net.mark();
      const total = (await page.evaluate("window.ugApp.select.list.total")) as number;
      await page.keyboard.press("Home");
      await sleep(500);
      for (let i = 0; i < 200; i++) {
        await page.keyboard.press("PageDown");
        await sleep(250);
        if (((await page.evaluate("window.ugApp.select.focusIndex")) as number) >= total - 1) break;
      }
      await sleep(2000);
      add("cover requests, whole list by PageDown", net.since(pagesMark, /\/cover(\?|$)/).length);
      add("cover MiB, whole list", net.since(pagesMark, /\/cover(\?|$)/).reduce((a, e) => a + e.bytes, 0) / 1048576);
      const m1 = await gcAndMemory(L);
      memRows.push([`run ${run + 1}: after paging the whole list`, m1.heapMb.toFixed(1), m1.nodes, memCols(m1.mem)]);
      // Back to the top: are covers fetched again?
      const backMark = net.mark();
      await page.keyboard.press("Home");
      await sleep(2000);
      add("cover requests on Home (seen before)", net.since(backMark, /\/cover(\?|$)/).length);

      // Search: type a word with pauses longer than the 160 ms debounce; per keystroke
      // the time from keydown to the new list's tiles in the DOM.
      await page.evaluate(`(() => {
        window.__kd = 0; window.__lists = [];
        window.addEventListener('keydown', () => { window.__kd = performance.now(); }, true);
        let last = null;
        (function f() { const s = window.ugApp.select; const l = s.list;
          if (l && l !== last && l.loaded && document.querySelector('.tile[data-id]:not([data-id=""])')) { last = l; window.__lists.push({ at: performance.now(), kd: window.__kd }); }
          requestAnimationFrame(f); })();
      })()`);
      for (const ch of "love") {
        await page.keyboard.type(ch);
        await sleep(700);
      }
      const lists = (await page.evaluate("window.__lists")) as { at: number; kd: number }[];
      for (const l of lists.slice(-4)) add("search: keystroke → new grid ms (incl. 160 ms debounce)", l.at - l.kd);
      await page.keyboard.press("Escape");
      await sleep(800);
      await page.evaluate("window.__lists = []");
      for (let i = 0; i < 4; i++) {
        await page.keyboard.press("Tab");
        await sleep(800);
      }
      for (const l of (await page.evaluate("window.__lists")) as { at: number; kd: number }[]) add("sort switch (Tab) → new grid ms", l.at - l.kd);

      // Preview: focus the next song; time to audible preview, bytes fetched in 10 s.
      await page.keyboard.press("Home");
      await sleep(1000);
      const audioMark = net.mark();
      await page.evaluate("window.__kd = 0");
      await page.keyboard.press("ArrowRight");
      const t = (await waitFor<number>(page, "window.ugApp.select.preview.position !== null ? performance.now() : 0", 10_000, 10)) ?? NaN;
      const kd = (await page.evaluate("window.__kd")) as number;
      add("preview: key → playing ms (incl. 450 ms debounce)", t - kd);
      await sleep(10_000);
      const aud = net.since(audioMark, /\/audio$/);
      add("preview: audio requests in 10 s", aud.length);
      add("preview: audio MiB in 10 s", aud.reduce((a, e) => a + e.bytes, 0) / 1048576);
      const size = (await page.evaluate(`fetch(window.ugApp.select.focused() ? '/api/v1/songs/' + window.ugApp.select.focused().id + '/audio' : '', { method: 'HEAD' }).then(r => +r.headers.get('content-length'))`)) as number;
      add("preview: audio file MiB", size / 1048576);
    } finally {
      await L.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
  report.note(
    `Tiles are ${imgFirst?.tilePx ?? "?"} device px wide; the covers drawn in them are ${median(imgFirst?.natural ?? [])} px wide (median natural width).`,
  );
  report.table(
    ["scroll action", "frame ms p50/p95/p99/max", "frames > 25 ms", "long tasks (n, total ms)", "cover requests (per run)", "detail requests (per run)"],
    Object.entries(scroll).map(([k, v]) => [
      k,
      pcts(v.ft),
      v.ft.filter((x) => x > 25).length,
      `${v.lt.length}, ${v.lt.reduce((a, b) => a + b, 0).toFixed(0)}`,
      v.covers.join("; "),
      v.detail.join("; "),
    ]),
  );
  report.table(
    ["measure", "median [min–max] over runs/samples"],
    Object.entries(misc).map(([k, v]) => [k, runs(v, k.includes("MiB") || k.includes("decode") ? 1 : 0)]),
  );
  report.table(["memory (after GC)", "JS heap MiB", "DOM nodes", "working set MiB"], memRows);
}

// -------------------------------------------------------------------------- electron: songs

interface SongPick {
  label: string;
  id: string;
}

async function pickSongs(L: Launched): Promise<SongPick[]> {
  const all = (await L.page.evaluate(`(async () => { const out = []; for (let o = 0; ; o += 500) {
    const p = await (await fetch('/api/v1/songs?limit=500&offset=' + o)).json(); out.push(...p.items); if (out.length >= p.total) break; }
    return out.filter((s) => s.playable && s.notes_end_ms && !s.duet).map((s) => ({ id: s.id, v: s.has_video, len: s.notes_end_ms, path: s.path })); })()`)) as {
    id: string;
    v: boolean;
    len: number;
    path: string;
  }[];
  const withV = all.filter((s) => s.v).sort((a, b) => a.len - b.len);
  const noV = all.filter((s) => !s.v);
  const near = (xs: typeof all, ms: number) => [...xs].sort((a, b) => Math.abs(a.len - ms) - Math.abs(b.len - ms))[0];
  const picks: SongPick[] = [
    { label: "short song, video", id: withV[0].id },
    { label: "~4 min song, video", id: near(withV, 220_000).id },
    { label: "longest song, video", id: withV[withV.length - 1].id },
    { label: "~4 min song, no video", id: near(noV, 220_000).id },
  ];
  // 1080p video for the frame-pacing check (ffprobe on candidates near 4 minutes).
  if (have("ffprobe")) {
    for (const s of [...withV].sort((a, b) => Math.abs(a.len - 220_000) - Math.abs(b.len - 220_000)).slice(0, 80)) {
      const d = (await L.page.evaluate(`fetch('/api/v1/songs/${s.id}').then(r => r.json()).then(d => d.media.video?.declared ?? null)`)) as string | null;
      if (!d) continue;
      const file = path.join(LIB, path.dirname(s.path), d);
      try {
        const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height,codec_name", "-of", "csv=p=0", file], { encoding: "utf8" }).trim();
        if (/h264,1080/.test(out)) {
          picks.push({ label: "~4 min song, 1080p H.264 video", id: s.id });
          break;
        }
      } catch {
        /* unreadable */
      }
    }
  }
  for (const p of picks) songIds[p.label] = p.id;
  return picks;
}

/**
 * Starts a song through the app and records the start-up steps. `quickStart: false` decodes
 * the whole audio file before starting (the behaviour before the quick start), for comparison.
 */
async function singAndTime(L: Launched, id: string, opts: { quickStart?: boolean } = {}): Promise<Record<string, number>> {
  const r = (await L.page.evaluate(
    `(async () => {
    const app = window.ugApp; const t0 = performance.now();
    const s = app.sing(${JSON.stringify(id)}, ${JSON.stringify(opts)});
    const out = { titleCard: NaN, playing: NaN, firstVideoFrame: NaN };
    await new Promise((resolve) => {
      let v = null;
      const f = () => {
        const now = performance.now();
        if (isNaN(out.titleCard) && document.querySelector('.title-card')) out.titleCard = now - t0;
        if (isNaN(out.playing) && s.state === 'playing') out.playing = now - t0;
        const vid = document.querySelector('.sing-bg video');
        if (vid && vid !== v) { v = vid; vid.requestVideoFrameCallback((t, m) => { out.firstVideoFrame = m.expectedDisplayTime - t0; out.videoMediaTime = m.mediaTime; }); }
        if (s.state === 'error') { out.error = 1; resolve(); return; }
        if (!isNaN(out.playing) && (!s.background || s.background.kind !== 'video' || !isNaN(out.firstVideoFrame) || now - t0 > 15000)) { resolve(); return; }
        if (now - t0 > 60000) { resolve(); return; }
        requestAnimationFrame(f);
      };
      requestAnimationFrame(f);
    });
    await s.engine.complete.catch(() => {});
    const b = s.engine.audioBuffer;
    return { ...out, ...s.loadTimes, pcmMb: b ? b.length * b.numberOfChannels * 4 / 1048576 : NaN, durationS: b ? b.duration : NaN,
      sampleRate: b ? b.sampleRate : NaN, bg: s.background ? s.background.kind : 'none', head: s.audioStart && s.audioStart.mode === 'head' ? 1 : 0,
      headMb: s.audioStart ? s.audioStart.headBytes / 1048576 : NaN, handoverMs: s.engine.handover && s.engine.handover.ctxTime !== null ? s.loadTimes.audioCompleteMs : NaN };
  })()`,
  )) as Record<string, number>;
  const size = (await L.page.evaluate(`fetch('/api/v1/songs/${id}/audio', { method: 'HEAD' }).then(r => +r.headers.get('content-length'))`)) as number;
  r.audioMb = size / 1048576;
  return r;
}

async function backToSelect(L: Launched): Promise<void> {
  await L.page.evaluate("window.ugApp.show(window.ugApp.select)");
  await sleep(500);
}

/** Pid of the game's renderer (the one "Tab" process). */
async function rendererPid(L: Launched): Promise<number | null> {
  const m = (await L.app.evaluate(({ app }) => app.getAppMetrics().map((x) => ({ type: x.type, pid: x.pid })))) as { type: string; pid: number }[];
  return m.find((x) => x.type === "Tab")?.pid ?? null;
}

/** Resets a process's peak resident size (VmHWM; Linux, own processes). */
function resetPeak(pid: number | null): boolean {
  try {
    if (pid) writeFileSync(`/proc/${pid}/clear_refs`, "5");
    return !!pid;
  } catch {
    return false;
  }
}

async function sectionSong(): Promise<void> {
  report.h("Song start (Enter → playing; 1920x1080, 1 player with a fake mic)");
  report.note(loadNote());
  const dataDir = await copyOfIndexed();
  const L = await launch({ library: LIB, dataDir, fakeMic: true });
  try {
    await waitFor(L.page, "performance.getEntriesByName('ug:grid').length", 60_000);
    await sleep(3000);
    const picks = await pickSongs(L);
    await L.page.evaluate(`(async () => { const w = window; w.ugSettings.update({ players: 1, micsConfigured: true });
      w.ugSettings.updateSlot(0, { name: 'P1', mic: 'local:Fake Default Audio Input#L', difficulty: 'medium' }); await w.ugMics().openAssigned(); })()`);
    const rows: (string | number)[][] = [];
    const memRows: (string | number)[][] = [];
    const streamRows: (string | number)[][] = [];
    const rpid = await rendererPid(L);
    for (const p of picks) {
      // The quick start (default) and the whole decode first, alternating.
      const res: Record<"quick" | "whole", Record<string, number>[]> = { quick: [], whole: [] };
      const peak: Record<"quick" | "whole", number[]> = { quick: [], whole: [] };
      const ws: Record<"quick" | "whole", number[]> = { quick: [], whole: [] };
      const frames: Record<"quick" | "whole", number[]> = { quick: [], whole: [] };
      for (let i = 0; i < RUNS; i++) {
        for (const mode of ["quick", "whole"] as const) {
          await backToSelect(L);
          await gcAndMemory(L);
          const before = procMem(rpid ?? 0).rssKb / 1024;
          const wsBefore = (await procSnapshot(L.app, L.srvPid)).mem.Tab;
          const peakOk = resetPeak(rpid);
          await startFrames(L);
          const r = await singAndTime(L, p.id, { quickStart: mode === "quick" });
          // Frame times over the first 5 s after Enter (the whole file decodes meanwhile).
          const rest = 5000 - r.playing;
          if (rest > 0) await sleep(rest);
          const fr = await stopFrames(L);
          res[mode].push(r);
          frames[mode].push(...fr.ft);
          if (peakOk) peak[mode].push(procMem(rpid ?? 0).hwmKb / 1024 - before);
          ws[mode].push((await procSnapshot(L.app, L.srvPid)).mem.Tab - wsBefore);
          await sleep(1000);
        }
      }
      await backToSelect(L);
      const c = (mode: "quick" | "whole", k: string, d = 0) => runs(res[mode].map((x) => x[k]), d);
      const q = res.quick;
      rows.push([
        p.label,
        `${c("quick", "durationS")} s`,
        c("quick", "audioMb", 1),
        q.every((x) => x.head) ? `head (${c("quick", "headMb", 2)} MiB)` : q.some((x) => x.head) ? "mixed" : "whole",
        c("quick", "playing"),
        c("whole", "playing"),
        c("quick", "audioDecodeMs"),
        c("whole", "audioDecodeMs"),
        c("quick", "audioCompleteMs"),
        c("quick", "titleCard"),
        res.quick[0].bg === "video" ? `${c("quick", "firstVideoFrame")} / ${c("whole", "firstVideoFrame")}` : "–",
      ]);
      const fp = (xs: number[]) => (xs.length ? `${quantile(xs, 0.99).toFixed(0)} / ${Math.max(...xs).toFixed(0)}` : "–");
      memRows.push([p.label, c("quick", "pcmMb", 0), `${runs(peak.quick)} / ${runs(peak.whole)}`, `${runs(ws.quick)} / ${runs(ws.whole)}`, `${fp(frames.quick)} / ${fp(frames.whole)}`]);
      // What streaming would cost instead: an <audio> element to 'playing'.
      const st = (await L.page.evaluate(`(async () => { const out = [];
        for (let i = 0; i < ${RUNS}; i++) { const a = new Audio(); a.muted = true; const t = performance.now();
          a.src = '/api/v1/songs/${p.id}/audio?x=' + i; await a.play().catch(() => {});
          await new Promise((r) => { if (!a.paused && a.readyState >= 3) r(); else a.addEventListener('playing', r, { once: true }); });
          out.push(performance.now() - t); a.pause(); a.removeAttribute('src'); a.load(); }
        return out; })()`)) as number[];
      streamRows.push([p.label, runs(st)]);
    }
    report.table(
      [
        "song",
        "audio length",
        "audio file MiB",
        "start from",
        "Enter → playing ms, quick start",
        "Enter → playing ms, whole decode first",
        "decode before start ms, quick",
        "decode before start ms, whole first",
        "whole file decoded (background) ms",
        "title card ms",
        "first video frame ms (quick / whole first)",
      ],
      rows,
    );
    report.note(
      "ms from `ugApp.sing()` (what Enter does), median [min–max] of the runs. \"whole decode first\" is the same build with `quickStart: false`, i.e. the behaviour before the quick start. The steps overlap (the video buffers while the audio decodes).",
    );
    report.table(
      ["song", "decoded PCM MiB", "renderer peak RSS above song select MiB (quick / whole first)", "renderer working set +MiB after 5 s (quick / whole first)", "frame ms p99 / max, first 5 s (quick / whole first)"],
      memRows,
    );
    report.table(["song", "streaming alternative: <audio> element src → playing ms"], streamRows);
    // Mic start: closing and reopening the assigned fake mic.
    const micMs = (await L.page.evaluate(`(async () => { const out = []; const m = window.ugMics();
      for (let i = 0; i < 3; i++) { for (const id of [...m.local.open.keys()]) m.local.close(id); const t = performance.now(); await m.openAssigned(); out.push(performance.now() - t); } return out; })()`)) as number[];
    report.note(`Opening the assigned mic (fake device, already permitted): ${runs(micMs)} ms.`);
  } finally {
    await L.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** Four players: synthetic perfect singers fed into the scorers (as in sing-perf.mts). */
const perfectSingers = (players = [0, 1, 2, 3]) => `(() => {
  const s = window.ugApp.current;
  s.players.forEach((p, i) => {
    if (!${JSON.stringify(players)}.includes(i)) return;
    const notes = s.timeline.tracks[p.track].lines.flatMap((l) => l.notes);
    let last = s.engine.songTimeMs(); let k = 0;
    const live = p.livePitch ? new p.livePitch.constructor(80) : null; p.livePitch = live;
    p.pitchSource = { drain() { const now = s.engine.songTimeMs(); const out = [];
      for (let t = last + 10; t <= now; t += 10) { while (k < notes.length && notes[k].endMs <= t) k++;
        const n = notes[k] && notes[k].startMs <= t ? notes[k] : null; out.push({ songMs: t, midi: n ? n.pitch + 60 + (i === 1 ? 1 : 0) : null, level: n ? 0.1 : 0.0005 });
        live?.push(n ? n.pitch + 60 + (i === 1 ? 1 : 0) : null, n ? 0.1 : 0.0005, performance.now()); }
      last = Math.max(last, now); return out; } };
  });
})()`;

async function setupFourPlayers(L: Launched): Promise<void> {
  await L.page.evaluate(`(async () => { const w = window; await w.ugMics().openAll(); w.ugSettings.update({ players: 4, micsConfigured: true, effects: 'full' });
    const L = 'local:Fake Default Audio Input#L', R = 'local:Fake Default Audio Input#R';
    [['Ann', L], ['Ben', R], ['Cleo', L], ['Dan', R]].forEach(([name, mic], i) => w.ugSettings.updateSlot(i, { name, mic, difficulty: 'medium' }));
    await w.ugMics().openAssigned(); })()`);
}

async function sectionSongs(): Promise<void> {
  report.h("Five songs in a row (4 players, video, 1920x1080): frame pacing, video, memory");
  report.note(loadNote());
  const dataDir = await copyOfIndexed();
  const L = await launch({ library: LIB, dataDir, fakeMic: true });
  try {
    await waitFor(L.page, "performance.getEntriesByName('ug:grid').length", 60_000);
    await sleep(3000);
    const picks = await pickSongs(L);
    const hd = picks.find((p) => p.label.includes("1080p")) ?? picks[1];
    // Five songs with video near 4 minutes, the 1080p one first.
    const others = (await L.page.evaluate(`(async () => { const p = await (await fetch('/api/v1/songs?has_video=true&playable=true&limit=500')).json();
      return p.items.filter((s) => !s.duet && s.notes_end_ms > 150000 && s.notes_end_ms < 300000).map((s) => s.id); })()`)) as string[];
    const list = [hd.id, ...others.filter((x) => x !== hd.id).slice(0, 4)];
    await setupFourPlayers(L);
    const m0 = await gcAndMemory(L);
    const rows: (string | number)[][] = [[0, "song select before", "–", "–", "–", "–", "–", m0.heapMb.toFixed(1), m0.nodes, m0.listeners, memCols(m0.mem), m0.serverRssMb.toFixed(0)]];
    for (let i = 0; i < list.length; i++) {
      await singAndTime(L, list[i]);
      await L.page.evaluate(perfectSingers());
      const c0 = await cpuTimes(L.app, L.srvPid);
      await startFrames(L);
      const QUALITY = "(() => { const q = document.querySelector('.sing-bg video')?.getVideoPlaybackQuality(); return q ? { droppedVideoFrames: q.droppedVideoFrames, totalVideoFrames: q.totalVideoFrames } : null; })()";
      const q0 = (await L.page.evaluate(QUALITY)) as { droppedVideoFrames: number; totalVideoFrames: number } | null;
      await sleep(i === 0 ? 30_000 : 15_000);
      const fr = await stopFrames(L);
      const q1 = (await L.page.evaluate(QUALITY)) as typeof q0;
      const cpu = cpuPercent(c0, await cpuTimes(L.app, L.srvPid));
      const vinfo = (await L.page.evaluate(
        "(() => { const v = document.querySelector('.sing-bg video'); return v ? `${v.videoWidth}x${v.videoHeight}` : 'none'; })()",
      )) as string;
      const draw = (await L.page.evaluate("window.ugApp.current.stats?.drawMs?.values?.() ?? []")) as number[];
      // Finish song → results → Enter → song select.
      const tRes = (await L.page.evaluate(`(async () => { const t = performance.now(); window.ugApp.current.choosePause(2);
        await new Promise((r) => { const f = () => document.querySelector('.screen.results') ? r() : requestAnimationFrame(f); f(); }); return performance.now() - t; })()`)) as number;
      await sleep(4000);
      const tBack = (await L.page.evaluate(`(async () => { const t = performance.now();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
        await new Promise((r) => { const f = () => window.ugApp.current === window.ugApp.select && document.querySelector('.tile[data-id]:not([data-id=""])') ? r() : requestAnimationFrame(f); f(); });
        return performance.now() - t; })()`)) as number;
      await sleep(3000);
      const m = await gcAndMemory(L);
      const dropped = q0 && q1 ? `${q1.droppedVideoFrames - q0.droppedVideoFrames}/${q1.totalVideoFrames - q0.totalVideoFrames}` : "–";
      rows.push([
        i + 1,
        `${vinfo}; frames ${pcts(fr.ft)}; >25 ms: ${fr.ft.filter((x) => x > 25).length}; draw p50 ${quantile(draw, 0.5)?.toFixed?.(2) ?? "–"}`,
        dropped,
        `renderer ${(cpu.Tab ?? NaN).toFixed(0)} / GPU ${(cpu.GPU ?? NaN).toFixed(0)} / browser ${(cpu.Browser ?? NaN).toFixed(0)} / audio+other ${(cpu.Utility ?? NaN).toFixed(0)} / server ${(cpu.server ?? NaN).toFixed(1)}`,
        tRes.toFixed(0),
        tBack.toFixed(0),
        fr.lt.length,
        m.heapMb.toFixed(1),
        m.nodes,
        m.listeners,
        memCols(m.mem),
        m.serverRssMb.toFixed(0),
      ]);
    }
    report.table(
      [
        "#",
        "while singing (video size; frame ms p50/p95/p99/max)",
        "dropped/total video frames",
        "CPU % while singing",
        "finish → results ms",
        "results → song select ms",
        "long tasks",
        "JS heap MiB (after GC, back in select)",
        "DOM nodes",
        "listeners",
        "working set MiB",
        "server RSS MiB",
      ],
      rows,
    );
  } finally {
    await L.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------- electron: background

async function sectionBackground(): Promise<void> {
  report.h("Background / occluded window while singing (video, perfect singer + a simulated phone)");
  report.note(loadNote());
  const dataDir = await copyOfIndexed();
  const L = await launch({ library: LIB, dataDir, fakeMic: true });
  let phone: FakePhone | null = null;
  try {
    await waitFor(L.page, "performance.getEntriesByName('ug:grid').length", 60_000);
    await sleep(3000);
    const picks = await pickSongs(L);
    const song = picks.find((p) => p.label === "longest song, video") ?? picks[1];
    const origin = (await L.page.evaluate("location.origin")) as string;
    phone = await fakePhone(`${origin.replace("http", "ws")}/ws/mic`, 7);
    const phoneKey = `phone:perf${String(7).padStart(20, "0")}`;
    await L.page.evaluate(`(async () => { const w = window; w.ugSettings.update({ players: 2, micsConfigured: true });
      w.ugSettings.updateSlot(0, { name: 'Ann', mic: 'local:Fake Default Audio Input#L', difficulty: 'medium' });
      w.ugSettings.updateSlot(1, { name: 'Ben', mic: ${JSON.stringify(phoneKey)}, difficulty: 'medium' });
      await w.ugMics().openAssigned(); })()`);
    await singAndTime(L, song.id);
    await L.page.evaluate(perfectSingers([0]));
    // Page-side counters: rAF frames, 100 ms timer ticks, phone frames delivered to the scorer.
    await L.page.evaluate(`(() => { const c = window.__bg = { raf: 0, timer: 0, phoneFrames: 0, maxGap: 0, last: performance.now() };
      (function f() { const n = performance.now(); c.maxGap = Math.max(c.maxGap, n - c.last); c.last = n; c.raf++; requestAnimationFrame(f); })();
      setInterval(() => c.timer++, 100);
      window.ugMics().subscribe(${JSON.stringify(phoneKey)}, (fr) => { c.phoneFrames += fr.length; }); })()`);
    const sample = async () =>
      (await L.page.evaluate(`(() => { const s = window.ugApp.current; const v = document.querySelector('.sing-bg video'); const c = window.__bg;
        const r = { raf: c.raf, timer: c.timer, phone: c.phoneFrames, maxGap: Math.max(c.maxGap, performance.now() - c.last), song: s.engine.songTimeMs(), wall: performance.now(),
          video: v ? v.currentTime * 1000 : NaN, drift: s.background?.sync?.controllerDriftMs ?? NaN, score0: s.players[0].score, score1: s.players[1].score,
          vis: document.visibilityState, focus: document.hasFocus(), dropped: v ? v.getVideoPlaybackQuality().droppedVideoFrames : NaN };
        c.maxGap = 0; return r; })()`)) as Record<string, number | string>;
    const win = async (fn: string) => L.app.evaluate(({ BrowserWindow }, f) => {
      const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().startsWith("http"))!;
      // eslint-disable-next-line no-new-func
      return new Function("w", "BrowserWindow", f)(w, BrowserWindow);
    }, fn);
    const states: [string, string, string][] = [
      ["shown, unfocused (baseline)", "", ""],
      ["minimised", "w.minimize()", "w.restore(); w.showInactive()"],
      ["hidden (hide())", "w.hide()", "w.showInactive()"],
      [
        "covered by another window",
        "globalThis.__cover = new BrowserWindow({ x: 0, y: 0, width: 1920, height: 1080, backgroundColor: '#202020', show: true }); globalThis.__cover.focus()",
        "globalThis.__cover.destroy()",
      ],
    ];
    const rows: (string | number)[][] = [];
    for (const [label, enter, leave] of states) {
      const a = await sample();
      if (enter) await win(enter);
      const t0 = Date.now();
      await sleep(20_000);
      // Sampled from Node while the state lasts: page evaluate goes through the renderer's main thread.
      const mid = await sample();
      const wallMid = Date.now() - t0;
      if (leave) await win(leave);
      await sleep(3000);
      const b = await sample();
      const n = (k: string) => (mid[k] as number) - (a[k] as number);
      rows.push([
        label,
        `${mid.vis}, focus ${mid.focus}`,
        ((n("raf") / wallMid) * 1000).toFixed(1),
        ((n("timer") / wallMid) * 1000).toFixed(1),
        (n("song") / wallMid).toFixed(3),
        ((n("phone") / wallMid) * 1000).toFixed(0),
        `${(mid.maxGap as number).toFixed(0)}`,
        `${a.score0}→${mid.score0}→${b.score0}`,
        `${a.score1}→${mid.score1}→${b.score1}`,
        `${(mid.drift as number).toFixed(0)} / ${(b.drift as number).toFixed(0)}`,
        `${n("dropped")}`,
      ]);
      await sleep(2000);
    }
    report.table(
      [
        "window state (20 s)",
        "page state",
        "rAF /s",
        "100 ms timer /s",
        "song clock / wall",
        "phone frames/s at the game",
        "longest rAF gap ms",
        "score P1 (perfect) before→during→after",
        "score P2 (phone, random notes)",
        "video drift ms during / 3 s after",
        "dropped video frames",
      ],
      rows,
    );
  } finally {
    phone?.stop();
    await L.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------- load / parse

async function sectionLoad(): Promise<void> {
  report.h("UI load: script parse/compile/evaluate (trace of a reload)");
  const dataDir = await copyOfIndexed();
  const L = await launch({ library: LIB, dataDir });
  try {
    await waitFor(L.page, "performance.getEntriesByName('ug:grid').length", 60_000);
    const rows: (string | number)[][] = [];
    const sums: Record<string, number[]> = {};
    for (let i = 0; i < RUNS; i++) {
      const events: { name: string; dur?: number; ph: string; cat: string }[] = [];
      L.cdp.on("Tracing.dataCollected", (e: { value: typeof events }) => events.push(...e.value));
      await L.cdp.send("Tracing.start", { categories: "devtools.timeline,v8,disabled-by-default-v8.compile", transferMode: "ReportEvents" });
      await L.page.reload();
      await waitFor(L.page, "performance.getEntriesByName('ug:grid').length", 60_000);
      await sleep(1500);
      const done = new Promise((r) => L.cdp.once("Tracing.tracingComplete", r));
      await L.cdp.send("Tracing.end");
      await done;
      L.cdp.removeAllListeners("Tracing.dataCollected");
      const group = (n: string) =>
        /^v8\.(compile|parseOnBackground|compileModule)|V8\.CompileCode|v8\.compileLazy/.test(n)
          ? "JS compile"
          : /EvaluateScript|v8\.evaluateModule|v8\.run/.test(n)
            ? "JS evaluate (top level)"
            : /wasm/i.test(n)
              ? "WebAssembly"
              : /ParseHTML/.test(n)
                ? "parse HTML"
                : /ParseAuthorStyleSheet/.test(n)
                  ? "parse CSS"
                  : /Decode Image|ImageDecodeTask/.test(n)
                    ? "image decode"
                    : /UpdateLayoutTree|RecalculateStyles/.test(n)
                      ? "style"
                      : /^Layout$/.test(n)
                        ? "layout"
                        : /^Paint$|RasterTask/.test(n)
                          ? "paint/raster"
                          : "";
      const acc: Record<string, number> = {};
      for (const e of events) {
        const g = group(e.name);
        if (g && e.ph === "X" && e.dur) acc[g] = (acc[g] ?? 0) + e.dur / 1000;
      }
      for (const [k, v] of Object.entries(acc)) (sums[k] ??= []).push(v);
      const nav = (await L.page.evaluate(`(() => { const n = performance.getEntriesByType('navigation')[0]; return { dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd,
        main: performance.getEntriesByName('ug:main')[0]?.startTime, grid: performance.getEntriesByName('ug:grid')[0]?.startTime }; })()`)) as Record<string, number>;
      for (const [k, v] of Object.entries(nav)) (sums[`reload → ${k}`] ??= []).push(v);
    }
    for (const [k, v] of Object.entries(sums)) rows.push([k, runs(v, 1)]);
    report.table(["what (summed thread time per reload)", "ms"], rows);
  } finally {
    await L.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------- main

async function main(): Promise<void> {
  report.note(`# ultragecko performance run ${new Date().toISOString()}`);
  report.note(`${os.cpus()[0]?.model} ×${os.cpus().length}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB RAM, ${os.platform()} ${os.release()}; ${RUNS} runs; ${loadNote()}`);
  try {
    if (only.includes("build")) {
      await sectionBuild();
      await sectionLoad();
    }
    if (only.includes("server")) await sectionServer();
    if (only.includes("phones")) await sectionPhones();
    if (only.includes("start")) await sectionStart();
    if (only.includes("select")) await sectionSelect();
    if (only.includes("song")) await sectionSong();
    if (only.includes("songs")) await sectionSongs();
    if (only.includes("background")) await sectionBackground();
  } finally {
    writeFileSync(path.join(OUT, "report.md"), report.lines.join("\n") + "\n");
    writeFileSync(path.join(OUT, "songs.json"), JSON.stringify(songIds, null, 2));
    rmSync(WORK, { recursive: true, force: true });
    console.log(`\nwritten to ${OUT}`);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
