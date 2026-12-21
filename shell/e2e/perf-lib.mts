/**
 * Helpers for e2e/perf.mts: statistics, tables, process metrics, a CDP network log and the
 * Electron launcher. Linux only for the /proc readings (other platforms print "–").
 */
import { _electron as electron, type ElectronApplication, type Page, type CDPSession } from "playwright-core";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { gameWindow } from "./lib.mts";

const require = createRequire(import.meta.url);
export const SHELL_DIR = path.resolve(import.meta.dirname, "..");
export const ROOT = path.resolve(SHELL_DIR, "..");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------------------ statistics

export function quantile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}
export const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** "median [min–max]" of repeated runs. */
export function runs(xs: number[], digits = 0): string {
  const ok = xs.filter((x) => Number.isFinite(x));
  if (!ok.length) return "–";
  const f = (x: number) => x.toFixed(digits);
  if (ok.length === 1) return f(ok[0]);
  return `${f(median(ok))} [${f(Math.min(...ok))}–${f(Math.max(...ok))}]`;
}

/** "p50 / p95 / p99 / max" of samples. */
export function pcts(xs: number[], digits = 1): string {
  if (!xs.length) return "–";
  const f = (x: number) => x.toFixed(digits);
  return `${f(quantile(xs, 0.5))} / ${f(quantile(xs, 0.95))} / ${f(quantile(xs, 0.99))} / ${f(Math.max(...xs))}`;
}

export const mb = (bytes: number, digits = 1) => (Number.isFinite(bytes) ? (bytes / 1048576).toFixed(digits) : "–");

// --------------------------------------------------------------------------------- report

export class Report {
  readonly lines: string[] = [];
  readonly data: Record<string, unknown> = {};

  h(title: string): void {
    this.out(`\n## ${title}\n`);
  }
  note(text: string): void {
    this.out(text);
  }
  table(head: string[], rows: (string | number)[][]): void {
    const md = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)];
    this.out(md.join("\n") + "\n");
  }
  private out(s: string): void {
    console.log(s);
    this.lines.push(s);
  }
}

/** Machine load, so a run on a busy machine can be recognised. */
export function loadNote(): string {
  const [l1, l5] = os.loadavg();
  return `load ${l1.toFixed(2)} / ${l5.toFixed(2)} (1/5 min) on ${os.cpus().length} threads`;
}

// ---------------------------------------------------------------------------- processes

/** Resident set size and peak (KiB) of a process, from /proc. */
export function procMem(pid: number): { rssKb: number; hwmKb: number } {
  try {
    const s = readFileSync(`/proc/${pid}/status`, "utf8");
    const get = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(s)?.[1] ?? NaN);
    return { rssKb: get("VmRSS"), hwmKb: get("VmHWM") };
  } catch {
    return { rssKb: NaN, hwmKb: NaN };
  }
}

/** CPU time (ms, user + system) a process has used so far. */
export function procCpuMs(pid: number): number {
  try {
    const f = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = f.slice(f.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(rest[11]) + Number(rest[12]);
    return (ticks * 1000) / 100; // USER_HZ is 100 on Linux
  } catch {
    return NaN;
  }
}

/** The ultragecko server started by the shell (a child of the Electron main process). */
export function serverPid(electronPid: number): number | null {
  try {
    const out = execFileSync("ps", ["-o", "pid=,comm=", "--ppid", String(electronPid)], { encoding: "utf8" });
    const line = out.split("\n").find((l) => /ultragecko/.test(l));
    return line ? Number(line.trim().split(/\s+/)[0]) : null;
  } catch {
    return null;
  }
}

export interface ProcSnapshot {
  /** Working set (MiB) per Electron process type (Browser, GPU, Tab, Utility…), summed. */
  mem: Record<string, number>;
  /** CPU % per process type since the previous getAppMetrics() call. */
  cpu: Record<string, number>;
  serverRssMb: number;
}

/** CPU time (ms) per Electron process type (from /proc), plus the server; diff two of these. */
export async function cpuTimes(app: ElectronApplication, srvPid: number | null): Promise<{ at: number; ms: Record<string, number> }> {
  const metrics = (await app.evaluate(({ app }) => app.getAppMetrics().map((m) => ({ type: m.type, pid: m.pid })))) as { type: string; pid: number }[];
  const ms: Record<string, number> = {};
  for (const m of metrics) ms[m.type] = (ms[m.type] ?? 0) + procCpuMs(m.pid);
  if (srvPid) ms.server = procCpuMs(srvPid);
  return { at: performance.now(), ms };
}

/** CPU % (of one core) per process type between two cpuTimes() readings. */
export function cpuPercent(a: { at: number; ms: Record<string, number> }, b: { at: number; ms: Record<string, number> }): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(b.ms)) out[k] = ((b.ms[k] - (a.ms[k] ?? 0)) / (b.at - a.at)) * 100;
  return out;
}

export async function procSnapshot(app: ElectronApplication, srvPid: number | null): Promise<ProcSnapshot> {
  const metrics = (await app.evaluate(({ app }) =>
    app.getAppMetrics().map((m) => ({ type: m.type, name: m.name ?? "", ws: m.memory.workingSetSize, cpu: m.cpu.percentCPUUsage })),
  )) as { type: string; name: string; ws: number; cpu: number }[];
  const mem: Record<string, number> = {};
  const cpu: Record<string, number> = {};
  for (const m of metrics) {
    const k = m.type === "Utility" ? `Utility(${m.name || "?"})` : m.type;
    mem[k] = (mem[k] ?? 0) + m.ws / 1024;
    cpu[k] = (cpu[k] ?? 0) + m.cpu;
  }
  return { mem, cpu, serverRssMb: srvPid ? procMem(srvPid).rssKb / 1024 : NaN };
}

// ------------------------------------------------------------------------------- network

interface NetEntry {
  url: string;
  status: number;
  bytes: number;
  fromCache: boolean;
  type: string;
}

/** Counts requests and transferred bytes through the DevTools protocol. */
export class NetLog {
  entries: NetEntry[] = [];
  private pending = new Map<string, NetEntry>();

  static async attach(cdp: CDPSession): Promise<NetLog> {
    const log = new NetLog();
    await cdp.send("Network.enable");
    cdp.on("Network.requestWillBeSent", (e) => {
      log.pending.set(e.requestId, { url: e.request.url, status: 0, bytes: 0, fromCache: false, type: e.type ?? "" });
    });
    cdp.on("Network.requestServedFromCache", (e) => {
      const p = log.pending.get(e.requestId);
      if (p) p.fromCache = true;
    });
    cdp.on("Network.responseReceived", (e) => {
      const p = log.pending.get(e.requestId);
      if (p) {
        p.status = e.response.status;
        if (e.response.fromDiskCache || e.response.fromMemoryCache) p.fromCache = true;
      }
    });
    cdp.on("Network.dataReceived", (e) => {
      const p = log.pending.get(e.requestId);
      if (p) p.bytes += e.encodedDataLength || e.dataLength;
    });
    const done = (e: { requestId: string; encodedDataLength?: number }) => {
      const p = log.pending.get(e.requestId);
      if (!p) return;
      if (e.encodedDataLength) p.bytes = Math.max(p.bytes, e.encodedDataLength);
      log.pending.delete(e.requestId);
      log.entries.push(p);
    };
    cdp.on("Network.loadingFinished", done);
    cdp.on("Network.loadingFailed", done);
    return log;
  }

  /** Entries since `mark` (an index from `mark()`), optionally filtered by URL. */
  since(mark: number, re?: RegExp): NetEntry[] {
    const all = [...this.entries.slice(mark), ...this.pending.values()];
    return re ? all.filter((e) => re.test(e.url)) : all;
  }
  mark(): number {
    return this.entries.length;
  }
}

export function netSummary(es: NetEntry[]): string {
  if (!es.length) return "0";
  const by = (s: number) => es.filter((e) => e.status === s).length;
  const cached = es.filter((e) => e.fromCache).length;
  const bytes = es.reduce((a, e) => a + e.bytes, 0);
  return `${es.length} req (${by(200)}×200, ${by(206)}×206, ${by(304)}×304, ${cached} cache), ${mb(bytes)} MiB`;
}

// -------------------------------------------------------------------------------- launch

export interface Launched {
  app: ElectronApplication;
  page: Page;
  cdp: CDPSession;
  /** Date.now() just before launching. */
  t0: number;
  srvPid: number | null;
  close(): Promise<void>;
}

export const RELEASE_BIN = path.join(SHELL_DIR, "..", "target", "release", process.platform === "win32" ? "ultragecko.exe" : "ultragecko");

export async function launch(opts: {
  library: string;
  dataDir: string;
  size?: string;
  fakeMic?: boolean;
  args?: string[];
}): Promise<Launched> {
  const t0 = Date.now();
  const app = await electron.launch({
    executablePath: require("electron") as unknown as string,
    args: [
      SHELL_DIR,
      "--automation",
      "--library",
      path.resolve(opts.library),
      "--data-dir",
      opts.dataDir,
      "--inactive",
      `--window-size=${opts.size ?? "1920x1080"}`,
      ...(opts.fakeMic ? ["--use-fake-device-for-media-stream"] : []),
      "--mute-audio",
      // Always the release server: the shell would otherwise take whichever of target/release
      // and target/debug is newer, and a debug build is ~10x slower at cover thumbnails.
      `--server-bin=${RELEASE_BIN}`,
      ...(opts.args ?? []),
    ],
    cwd: SHELL_DIR,
    timeout: 120_000,
  });
  const page = await gameWindow(app);
  page.on("pageerror", (e) => console.log(`[page exception] ${e.message}`));
  const cdp = await page.context().newCDPSession(page);
  let srvPid: number | null = null;
  for (let i = 0; i < 50 && !srvPid; i++) {
    srvPid = serverPid(app.process().pid!);
    if (!srvPid) await sleep(100);
  }
  return {
    app,
    page,
    cdp,
    t0,
    srvPid,
    async close() {
      const pid = app.process().pid;
      await app.close().catch(() => {});
      // Never leave an Electron or server process behind.
      if (pid) {
        try {
          process.kill(pid, 0);
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
      if (srvPid) {
        for (let i = 0; i < 30; i++) {
          try {
            process.kill(srvPid, 0);
          } catch {
            break;
          }
          await sleep(100);
          if (i === 29) process.kill(srvPid, "SIGKILL");
        }
      }
    },
  };
}

/**
 * A game started without Playwright, driven over a plain DevTools connection that never
 * enables the Network domain. Measured: with Playwright attached, Chromium's DevTools
 * network agent keeps a copy of every response body in the renderer (each 6 MiB audio
 * fetch left 8.4 MiB until a cap of ~175 MiB), which a real session does not have; memory
 * over many songs is therefore measured this way (e2e/soak.mts).
 */
export interface RawLaunched {
  pid: number;
  srvPid: number | null;
  /** Evaluates a page expression (promises awaited) and returns its JSON value. */
  evaluate<T = unknown>(expr: string): Promise<T>;
  /** A raw DevTools command on the page. */
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** The game's processes by type (from /proc): renderer, gpu, audio, utility, browser. */
  processes(): { type: string; pid: number }[];
  close(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

function children(pid: number): number[] {
  const out: number[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = readFileSync(`/proc/${d}/stat`, "utf8");
      if (Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]) === pid) out.push(Number(d));
    } catch {
      /* gone */
    }
  }
  return out;
}

export async function launchRaw(opts: { library: string; dataDir: string; size?: string; fakeMic?: boolean; args?: string[] }): Promise<RawLaunched> {
  const port = await freePort();
  const child = spawn(
    require("electron") as unknown as string,
    [
      SHELL_DIR,
      "--automation",
      "--library",
      path.resolve(opts.library),
      "--data-dir",
      opts.dataDir,
      "--inactive",
      `--window-size=${opts.size ?? "1920x1080"}`,
      ...(opts.fakeMic ? ["--use-fake-device-for-media-stream"] : []),
      "--mute-audio",
      `--server-bin=${RELEASE_BIN}`,
      `--remote-debugging-port=${port}`,
      ...(opts.args ?? []),
    ],
    { cwd: SHELL_DIR, stdio: "ignore" },
  );
  const pid = child.pid!;
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 300 && !target; i++) {
    await sleep(200);
    try {
      const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
      target = list.find((t) => t.type === "page" && /^https?:/.test(t.url) && /automation=1/.test(t.url));
    } catch {
      /* not up yet */
    }
  }
  if (!target) {
    child.kill("SIGKILL");
    throw new Error("the game window did not come up");
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener("open", r);
    ws.addEventListener("error", j);
  });
  let id = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: { message: string } };
    const p = m.id !== undefined ? pending.get(m.id) : undefined;
    if (!p) return;
    pending.delete(m.id!);
    if (m.error) p.reject(new Error(m.error.message));
    else p.resolve(m.result);
  });
  const send = <T,>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => {
      const i = ++id;
      pending.set(i, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  // As Playwright does: an inactive window (--inactive) on Wayland gets no animation
  // frames otherwise (measured: 1 frame/s, then 58 with it).
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  let srvPid: number | null = null;
  for (let i = 0; i < 50 && !srvPid; i++) {
    srvPid = serverPid(pid);
    if (!srvPid) await sleep(100);
  }
  return {
    pid,
    srvPid,
    send,
    async evaluate<T>(expr: string): Promise<T> {
      const r = await send<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } }>("Runtime.evaluate", {
        expression: expr,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    processes() {
      const out: { type: string; pid: number }[] = [{ type: "browser", pid }];
      const walk = (p: number) => {
        for (const c of children(p)) {
          let cmd = "";
          try {
            cmd = readFileSync(`/proc/${c}/cmdline`, "utf8");
          } catch {
            continue;
          }
          const t = /--type=([a-z-]+)/.exec(cmd)?.[1];
          if (t === "renderer") out.push({ type: "renderer", pid: c });
          else if (t === "gpu-process") out.push({ type: "gpu", pid: c });
          else if (t === "utility") out.push({ type: /audio/i.test(cmd) ? "audio" : "utility", pid: c });
          else if (t) out.push({ type: t, pid: c });
          walk(c);
        }
      };
      walk(pid);
      return out;
    },
    async close() {
      ws.close();
      child.kill("SIGTERM");
      for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) await sleep(100);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (srvPid) {
        for (let i = 0; i < 30; i++) {
          try {
            process.kill(srvPid, 0);
          } catch {
            break;
          }
          await sleep(100);
          if (i === 29) process.kill(srvPid, "SIGKILL");
        }
      }
    },
  };
}

/** Waits for `fn` (a page expression) to be truthy; returns its value or null on timeout. */
export async function waitFor<T>(page: Page, expr: string, timeoutMs = 30_000, everyMs = 50): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = (await page.evaluate(expr).catch(() => null)) as T | null;
    if (v) return v;
    await sleep(everyMs);
  }
  return null;
}

export function have(cmd: string): boolean {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function fileSize(p: string): number {
  return existsSync(p) ? statSync(p).size : NaN;
}
