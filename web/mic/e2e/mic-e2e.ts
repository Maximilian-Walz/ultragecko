// End-to-end test of the phone-mic path, run with `pnpm e2e` (Node >= 23 runs
// this TypeScript directly).
//
// 1. Generates test WAVs (scripts/gen-test-audio.sh, ffmpeg).
// 2. Starts the ultragecko server on free ports with a throwaway data and cert dir
//    (never the user's data dir).
// 3. Subscribes to /ws/host like a host UI (including clock sync).
// 4. For each WAV, launches Chromium with a fake microphone playing the file,
//    opens the phone page via the advertised https:// LAN URL, taps Start,
//    and checks the pitch frames relayed to the host.
//
// Prerequisites: `pnpm build` in web/mic (the server serves web/mic/dist).
// Env: UG_BIN (server binary, default target/debug/ultragecko built here),
//      CHROMIUM (browser executable), COLLECT_MS (default 10000).

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import readline from "node:readline";
import { chromium } from "playwright-core";
import { findChromium } from "../../../shell/e2e/lib.mts";
import { ClockSync } from "../../pitch/src/clock.ts";
import type { MicInfo, PitchFrame, ServerToHost } from "../../pitch/src/protocol.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const COLLECT_MS = Number(process.env.COLLECT_MS ?? 10_000);
const WARMUP_MS = 1000;

interface Scenario {
  name: string;
  wav: string;
  /** Expected MIDI notes (any order); voiced frames must be near one of them. */
  notes: number[];
  /** Expected duration of each note in ms, if the file steps through notes. */
  stepMs?: number;
  expectRests: boolean;
}

const SCENARIOS: Scenario[] = [
  { name: "sine A4 440 Hz", wav: "sine-a4.wav", notes: [69], expectRests: false },
  {
    name: "melody C4 D4 E4 F4 G4 A4 + rest, 500 ms steps",
    wav: "melody-c4-a4.wav",
    notes: [60, 62, 64, 65, 67, 69],
    stepMs: 500,
    expectRests: true,
  },
];

interface Received {
  frame: PitchFrame;
  /** Host-clock time when this test process received it (via its own sync). */
  rxHostMs: number;
  serverRxMs: number;
}

function stats(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const pct = (p: number) => s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  const avg = s.reduce((a, b) => a + b, 0) / s.length;
  const f = (x: number) => x.toFixed(1);
  return `n=${s.length} min=${f(s[0])} avg=${f(avg)} p50=${f(pct(50))} p95=${f(pct(95))} max=${f(s[s.length - 1])} ms`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const audioDir = join(ROOT, "testdata/generated/mic-e2e");
  execFileSync(join(ROOT, "scripts/gen-test-audio.sh"), [audioDir], { stdio: "inherit" });
  if (!existsSync(join(ROOT, "web/mic/dist/mic.html"))) throw new Error("run `pnpm build` in web/mic first");

  let bin = process.env.UG_BIN;
  if (!bin) {
    execFileSync("cargo", ["build", "-p", "ultragecko-server"], { cwd: ROOT, stdio: "inherit" });
    bin = join(ROOT, "target/debug/ultragecko");
  }
  // A throwaway data dir (settings, index, certificate): never the user's.
  const work = mkdtempSync(join(tmpdir(), "ug-mic-e2e-"));
  const server = spawn(
    bin,
    ["serve", "--https-port", "0", "--http-port", "0", "--exit-on-stdin-close", "--data-dir", join(work, "data"), "--cert-dir", join(work, "certs"),
      "--web-dir", join(ROOT, "web/mic/dist")],
    { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] },
  );
  const cleanup = () => {
    server.kill();
    rmSync(work, { recursive: true, force: true });
  };
  process.on("exit", cleanup);

  try {
    // The server prints its ports once it listens.
    const ready = await new Promise<{ http_url: string; phone_url: string }>((res, rej) => {
      const t = setTimeout(() => rej(new Error("server not ready in 30 s")), 30_000);
      readline.createInterface({ input: server.stdout! }).on("line", (l) => {
        if (!l.startsWith("ULTRAGECKO_READY ")) return;
        clearTimeout(t);
        res(JSON.parse(l.slice("ULTRAGECKO_READY ".length)) as { http_url: string; phone_url: string });
      });
      server.once("exit", (c) => rej(new Error(`server exited (${c})`)));
    });
    const httpUrl = new URL(ready.http_url);

    // Host subscriber.
    const ws = new WebSocket(`ws://${httpUrl.host}/ws/host`);
    const clock = new ClockSync({
      sendPing: (id, t0) => {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(JSON.stringify({ type: "ping", id, t0 }));
        return true;
      },
    });
    let phoneUrl = "";
    const mics = new Map<number, MicInfo>();
    const frames = new Map<number, Received[]>();
    const disconnected = new Set<number>();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data as string) as ServerToHost;
      if (msg.type === "pong") clock.onPong(msg);
      else if (msg.type === "snapshot") phoneUrl = msg.phone_url;
      else if (msg.type === "mic_connected") mics.set(msg.mic.mic_id, msg.mic);
      else if (msg.type === "mic_sync") Object.assign(mics.get(msg.mic_id) ?? {}, msg);
      else if (msg.type === "mic_disconnected") disconnected.add(msg.mic_id);
      else if (msg.type === "mic_frames") {
        const rx = clock.hostNow();
        if (rx === null) return;
        const list = frames.get(msg.mic_id) ?? [];
        frames.set(msg.mic_id, list);
        for (const frame of msg.frames) list.push({ frame, rxHostMs: rx, serverRxMs: msg.server_rx_ms });
      }
    };
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });
    clock.start();
    const syncDeadline = Date.now() + 15_000;
    while (!phoneUrl || !clock.current) {
      if (Date.now() > syncDeadline) throw new Error(`no snapshot or clock sync from /ws/host in 15 s (phone URL: ${phoneUrl || "none"})`);
      await sleep(50);
    }
    const pageUrl = phoneUrl;
    console.log(`\nphone URL ${pageUrl}; test host clock sync rtt=${clock.current.rttMs.toFixed(2)} ms`);

    let failures = 0;
    for (const sc of SCENARIOS) {
      const result = await runScenario(sc, join(audioDir, sc.wav), pageUrl, mics, frames, disconnected);
      failures += result;
    }
    ws.close();
    clock.stop();
    console.log(failures === 0 ? "\nE2E PASSED" : `\nE2E FAILED (${failures} check(s))`);
    process.exitCode = failures === 0 ? 0 : 1;
  } finally {
    cleanup();
  }
}

async function runScenario(
  sc: Scenario,
  wav: string,
  pageUrl: string,
  mics: Map<number, MicInfo>,
  frames: Map<number, Received[]>,
  disconnected: Set<number>,
): Promise<number> {
  console.log(`\n=== ${sc.name} (${wav})`);
  const browser = await chromium.launch({
    executablePath: findChromium(),
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${wav}`,
      "--ignore-certificate-errors",
    ],
  });
  const name = `e2e ${sc.wav}`;
  let micId: number | undefined;
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    page.on("console", (m) => console.log(`  [page ${m.type()}] ${m.text()}`));
    page.on("pageerror", (e) => console.log(`  [page error] ${e.message}`));
    await page.goto(pageUrl);
    await page.fill("#name", name);
    await page.click("#start");

    const deadline = Date.now() + 10_000;
    while (micId === undefined) {
      micId = [...mics.values()].find((m) => m.name === name)?.mic_id;
      if (Date.now() > deadline) {
        const err = await page.locator("#error").textContent();
        throw new Error(`mic never said hello; page error: ${err}`);
      }
      await sleep(50);
    }
    while (!frames.get(micId)?.length) {
      if (Date.now() > deadline) throw new Error("no frames received");
      await sleep(50);
    }
    await sleep(COLLECT_MS);
    console.log(
      `  phone page shows: note=${await page.locator("#note").textContent()} rtt=${await page.locator("#rtt").textContent()} rate=${await page.locator("#rate").textContent()}`,
    );
  } finally {
    await browser.close();
  }

  const all = frames.get(micId) ?? [];
  const t0 = all[0].frame.t_host_ms;
  const rx = all.filter((r) => r.frame.t_host_ms - t0 >= WARMUP_MS);
  const voiced = rx.filter((r) => r.frame.midi !== null);
  const nearest = (m: number) => sc.notes.reduce((a, b) => (Math.abs(b - m) < Math.abs(a - m) ? b : a));
  const onNote = voiced.filter((r) => Math.abs(r.frame.midi! - nearest(r.frame.midi!)) <= 0.3);
  const info = mics.get(micId)!;

  let failed = 0;
  const check = (ok: boolean, what: string) => {
    console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
    if (!ok) failed++;
  };
  const pct = (a: number, b: number) => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`;

  const span = rx.length > 1 ? rx[rx.length - 1].frame.t_host_ms - rx[0].frame.t_host_ms : 0;
  console.log(
    `  mic #${micId}: sample_rate=${info.sample_rate} Hz, mic clock sync rtt=${info.rtt_ms?.toFixed(2)} ms offset=${info.offset_ms?.toFixed(1)} ms`,
  );
  console.log(
    `  frames after ${WARMUP_MS} ms warmup: ${rx.length} over ${(span / 1000).toFixed(2)} s (${((rx.length / span) * 1000).toFixed(1)}/s), voiced ${voiced.length} (${pct(voiced.length, rx.length)})`,
  );
  check(rx.length > (COLLECT_MS - WARMUP_MS) / 20, "frame rate >= 50/s");
  check(
    onNote.length / Math.max(1, voiced.length) >= 0.9,
    `voiced frames within ±30 cents of an expected note: ${onNote.length}/${voiced.length} (${pct(onNote.length, voiced.length)})`,
  );
  for (const n of sc.notes) {
    const hits = onNote.filter((r) => nearest(r.frame.midi!) === n).map((r) => r.frame.midi!);
    const errCents = hits.map((m) => Math.abs(m - n) * 100);
    const mean = errCents.reduce((a, b) => a + b, 0) / Math.max(1, errCents.length);
    check(
      hits.length >= 10,
      `note ${n}: ${hits.length} frames, mean |error| ${mean.toFixed(1)} cents, max ${Math.max(0, ...errCents).toFixed(1)} cents`,
    );
  }
  const unvoiced = rx.length - voiced.length;
  if (sc.expectRests) {
    check(unvoiced >= rx.length * 0.05, `rests detected as unvoiced: ${unvoiced} frames (${pct(unvoiced, rx.length)})`);
  } else {
    check(voiced.length >= rx.length * 0.95, `continuous tone voiced: ${pct(voiced.length, rx.length)}`);
  }

  if (sc.stepMs) {
    // Timestamps must reproduce the melody's rhythm: lengths of runs of the
    // same note, excluding the partial first and last ones.
    const runs: { note: number | null; start: number; end: number }[] = [];
    for (const r of rx) {
      const note = r.frame.midi === null ? null : Math.round(r.frame.midi);
      const last = runs[runs.length - 1];
      if (last && last.note === note) last.end = r.frame.t_host_ms;
      else runs.push({ note, start: r.frame.t_host_ms, end: r.frame.t_host_ms });
    }
    const lens = runs
      .slice(1, -1)
      .map((r, i) => ({ r, next: runs[i + 2] }))
      .filter(({ r }) => r.note !== null && r.end - r.start > sc.stepMs! / 2)
      .map(({ r, next }) => next.start - r.start);
    const sorted = [...lens].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    check(
      Math.abs(median - sc.stepMs) <= 25,
      `note run length from t_host_ms: median ${median.toFixed(1)} ms (expected ${sc.stepMs}), ${stats(lens)}`,
    );
  }

  console.log(`  frame age at test host (host now at receipt - t_host_ms): ${stats(rx.map((r) => r.rxHostMs - r.frame.t_host_ms))}`);
  console.log(`  frame age at server (server_rx_ms - t_host_ms):            ${stats(rx.map((r) => r.serverRxMs - r.frame.t_host_ms))}`);

  // The browser was closed: the server must report the disconnect.
  const deadline = Date.now() + 3000;
  while (!disconnected.has(micId) && Date.now() < deadline) await sleep(50);
  check(disconnected.has(micId), "mic_disconnected relayed after the page closed");
  return failed;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
