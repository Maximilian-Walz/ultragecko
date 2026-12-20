/**
 * Starts the `ultragecko` server binary as a child process and waits until it reports its
 * ports (the `ULTRAGECKO_READY {json}` line on stdout).
 *
 * Binary resolution: `--server-bin=PATH`, else $ULTRAGECKO_BIN; else in a packaged app the
 * binary bundled next to the app (process.resourcesPath, see shell/electron-builder.yml), and
 * in a repository checkout the newer of target/release/ultragecko and target/debug/ultragecko.
 * The child gets `--exit-on-stdin-close`, so it also goes away if the shell crashes.
 *
 * Stopping: stdin is closed first, which makes the server shut down cleanly on every platform
 * (on Windows `kill()` would be TerminateProcess); SIGTERM (also clean on Unix) and finally
 * SIGKILL follow only if it has not exited in time.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";

export interface ServerInfo {
  http_port: number;
  https_port: number;
  http_url: string;
  phone_url: string;
  /** "ready", "not_configured" or "unavailable" (see GET /api/v1/library). */
  library: string;
  data_dir: string;
}

export interface RunningServer {
  info: ServerInfo;
  child: ChildProcess;
  /** Clean shutdown (see above); resolves once the process has exited. */
  stop(): Promise<void>;
  /** For `process.on("exit")`, which cannot wait: close stdin, then SIGTERM. */
  stopNow(): void;
  /**
   * Called once if the server exits without being asked to (crash, killed): the reason
   * (exit code or signal) and its last lines of error output.
   */
  onUnexpectedExit(cb: (reason: string, lastOutput: string[]) => void): void;
}

const READY_PREFIX = "ULTRAGECKO_READY ";
const READY_TIMEOUT_MS = 30_000;
/** How long a stopping server gets after stdin closes, then after SIGTERM. */
const STOP_GRACE_MS = 3_000;
const TERM_GRACE_MS = 2_000;
/** Lines of the server's output kept for the crash dialog. */
const KEEP_OUTPUT_LINES = 20;
/** Phones remember the HTTPS port (certificate exception, QR code), so prefer the default. */
const PREFERRED_HTTPS_PORT = 8443;

/** `repoRoot`: the checkout the shell runs from, or null in a packaged app. */
export function resolveServerBin(repoRoot: string | null, override?: string): string {
  const explicit = override ?? process.env.ULTRAGECKO_BIN;
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`server binary not found: ${explicit}`);
    return path.resolve(explicit);
  }
  const exe = process.platform === "win32" ? "ultragecko.exe" : "ultragecko";
  if (repoRoot === null) {
    const bundled = path.join(process.resourcesPath, exe);
    if (!existsSync(bundled)) throw new Error(`the game server is missing from this installation (${bundled}); please reinstall ultragecko`);
    return bundled;
  }
  const candidates = ["release", "debug"]
    .map((p) => path.join(repoRoot, "target", p, exe))
    .filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (candidates.length === 0) {
    throw new Error(
      `no ultragecko binary in ${path.join(repoRoot, "target")}; build it with \`cargo build -p ultragecko-server\` ` +
        "or pass --server-bin=PATH / set ULTRAGECKO_BIN",
    );
  }
  return candidates[0];
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host: "0.0.0.0", exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

export async function startServer(opts: { bin: string; cwd: string; args: string[] }): Promise<RunningServer> {
  const httpsPort = (await portFree(PREFERRED_HTTPS_PORT)) ? PREFERRED_HTTPS_PORT : 0;
  const args = ["serve", "--http-port", "0", "--https-port", String(httpsPort), "--exit-on-stdin-close", ...opts.args];
  console.log(`[shell] starting ${opts.bin} ${args.join(" ")}`);
  // windowsHide: the server is a console program; started from the (GUI) game on Windows it
  // would otherwise get a console window of its own.
  const child = spawn(opts.bin, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  // Forward the server's output (its log goes to stdout, panics to stderr), keeping the tail
  // for an error report. ANSI colours are stripped from what is kept.
  const outputTail: string[] = [];
  const remember = (line: string) => {
    const plain = line.replace(/\x1b\[[0-9;]*m/g, "").trim();
    if (!plain || /[█▀▄]/.test(plain)) return; // blank lines, the QR code
    outputTail.push(plain);
    if (outputTail.length > KEEP_OUTPUT_LINES) outputTail.shift();
  };
  readline.createInterface({ input: child.stderr! }).on("line", (line) => {
    process.stderr.write(`${line}\n`);
    remember(line);
  });
  child.stdin!.on("error", () => {}); // EPIPE once the server is gone
  let stopping = false;
  const stopNow = () => {
    stopping = true;
    if (exited()) return;
    child.stdin!.end();
    // On Windows kill() is TerminateProcess; the closed stdin (and this process ending) is enough.
    if (process.platform !== "win32") child.kill("SIGTERM");
  };
  const stop = (): Promise<void> => {
    stopping = true;
    if (exited()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timers: NodeJS.Timeout[] = [];
      child.once("exit", () => {
        for (const t of timers) clearTimeout(t);
        resolve();
      });
      child.stdin!.end();
      timers.push(
        setTimeout(() => {
          if (!exited()) child.kill("SIGTERM");
        }, STOP_GRACE_MS),
        setTimeout(() => {
          if (!exited()) child.kill("SIGKILL");
        }, STOP_GRACE_MS + TERM_GRACE_MS),
      );
    });
  };
  let unexpected: ((reason: string, lastOutput: string[]) => void) | undefined;

  const info = await new Promise<ServerInfo>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not report ready within 30 s")), READY_TIMEOUT_MS);
    const lines = readline.createInterface({ input: child.stdout! });
    lines.on("line", (line) => {
      if (line.startsWith(READY_PREFIX)) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(line.slice(READY_PREFIX.length)) as ServerInfo);
        } catch (e) {
          reject(e as Error);
        }
      } else if (line.trim()) {
        console.log(`[server] ${line}`);
        remember(line);
      }
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`server exited before it was ready (code ${code}, signal ${signal})`));
    });
  }).catch((e: unknown) => {
    stopNow();
    const tail = outputTail.length ? `\n${outputTail.slice(-8).join("\n")}` : "";
    throw new Error(`${(e as Error).message ?? e}${tail}`);
  });
  child.on("exit", (code, signal) => {
    console.log(`[shell] server exited (code ${code}, signal ${signal})`);
    if (!stopping && unexpected) unexpected(signal ? `it was ended by signal ${signal}` : `it exited with code ${code}`, [...outputTail]);
  });
  return {
    info,
    child,
    stop,
    stopNow,
    onUnexpectedExit: (cb) => {
      unexpected = cb;
    },
  };
}

/** Dev mode: Vite with HMR on web/app, proxying /api and /ws to the server. */
export async function startVite(repoRoot: string, serverUrl: string, port = 5173): Promise<{ url: string; stop(): void }> {
  const appDir = path.join(repoRoot, "web", "app");
  const viteBin = path.join(appDir, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(viteBin)) throw new Error(`vite not installed (${viteBin}); run pnpm install`);
  const child = spawn(process.env.UG_NODE ?? "node", [viteBin, "--strictPort"], {
    cwd: appDir,
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
    env: { ...process.env, UG_SERVER_URL: serverUrl.replace(/\/$/, ""), UG_VITE_PORT: String(port) },
  });
  const url = `http://localhost:${port}/`;
  const stop = () => {
    if (child.exitCode === null) child.kill("SIGTERM");
  };
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`vite exited (code ${child.exitCode})`);
    try {
      if ((await fetch(url)).ok) return { url, stop };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  stop();
  throw new Error("vite dev server did not start");
}
