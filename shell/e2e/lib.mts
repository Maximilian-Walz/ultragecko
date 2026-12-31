/**
 * Shared helpers of the e2e scripts: options, checks, condition waits that fail loudly, the
 * default (generated demo) library, Chromium for simulated phones, and the automation flag
 * that makes the game expose its test hooks (window.ugApp, ugMics, ugSettings, ugQueue,
 * ugPitch; see web/pitch/src/automation.ts): every suite launches the shell with
 * `--automation`, and phone pages get the flag from an init script (`automate`).
 */
import type { BrowserContext, ElectronApplication, Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

export const SHELL_DIR = path.resolve(import.meta.dirname, "..");
export const ROOT = path.resolve(SHELL_DIR, "..");
/** Made-up songs (scripts/gen-demo-library.py): the default library of every suite. */
export const DEMO_LIBRARY = path.join(ROOT, "testdata/generated/demo-library");

/**
 * How a suite starts the game: the shell of this checkout with the Electron from node_modules,
 * or with `--app PATH` a packaged build (the AppImage, shell/release/linux-unpacked/ultragecko,
 * an installed ultragecko.exe), which then runs the UI and server it bundles. `args` are the
 * shell's own options (main.ts).
 */
export function gameLaunch(args: string[]): { executablePath: string; args: string[]; cwd: string } {
  const app = opt("app");
  if (app) return { executablePath: path.resolve(app), args, cwd: tmpdir() };
  const electron = createRequire(import.meta.url)("electron") as string;
  return { executablePath: electron, args: [SHELL_DIR, ...args], cwd: SHELL_DIR };
}

/** `--name VALUE` from the command line. */
export function opt(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

export function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The song library to test with: `--library DIR` (only read), else the generated demo
 * library. The generator runs every time (needs Python with Pillow, Node and ffmpeg): it only
 * adds songs that are missing, so a library made by an older generator gets the new ones.
 */
export function library(): { dir: string; demo: boolean } {
  const given = opt("library");
  if (given) return { dir: path.resolve(given), demo: path.resolve(given) === DEMO_LIBRARY };
  const existed = existsSync(DEMO_LIBRARY);
  if (!existed) console.log("generating the demo library (scripts/gen-demo-library.py)");
  try {
    const out = execFileSync(process.platform === "win32" ? "python" : "python3", [path.join(ROOT, "scripts/gen-demo-library.py")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    if (!existed || /^chart /m.test(out)) process.stdout.write(out);
  } catch (e) {
    // An up-to-date library does not need the generator's tools.
    if (!existed) throw e;
    console.warn(`warning: the demo library could not be updated (${e instanceof Error ? e.message : e})`);
  }
  return { dir: DEMO_LIBRARY, demo: true };
}

let failures = 0;

/** Logs PASS/FAIL; failures are counted (failureCount) and set the exit code. */
export function check(ok: boolean, what: string, detail: unknown = ""): boolean {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail !== "" ? `  (${typeof detail === "string" ? detail : JSON.stringify(detail)})` : ""}`);
  if (!ok) {
    failures++;
    process.exitCode = 1;
  }
  return ok;
}

export function failureCount(): number {
  return failures;
}

/** Evaluates `fn` in the page until it is truthy; null after `timeoutMs`. */
export async function waitFor<T>(page: Page, fn: string, timeoutMs = 15_000): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await page.evaluate(fn);
      if (v) return v as T;
    } catch {
      // page navigating (reload)
    }
    await sleep(100);
  }
  return null;
}

/** Like waitFor, but a timeout throws (naming what was waited for) instead of returning null. */
export async function waitOrFail<T>(page: Page, fn: string, what: string, timeoutMs = 15_000): Promise<T> {
  const v = await waitFor<T>(page, fn, timeoutMs);
  if (v === null) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
  return v;
}

/** Polls a Node-side condition; a timeout throws. */
export async function until<T>(fn: () => Promise<T> | T, what: string, timeoutMs = 15_000, everyMs = 100): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() >= end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** Chromium of playwright's cache (simulated phones), or $CHROMIUM. */
export function findChromium(): string {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base =
    process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA ?? homedir(), "ms-playwright")
      : process.platform === "darwin"
        ? path.join(homedir(), "Library/Caches/ms-playwright")
        : path.join(homedir(), ".cache/ms-playwright");
  const exe =
    process.platform === "win32"
      ? "chrome-win/chrome.exe"
      : process.platform === "darwin"
        ? "chrome-mac/Chromium.app/Contents/MacOS/Chromium"
        : "chrome-linux64/chrome";
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort() : [];
  for (const d of dirs.reverse()) {
    for (const e of [exe, exe.replace("chrome-win/", "chrome-win64/")]) {
      const p = path.join(base, d, e);
      if (existsSync(p)) return p;
    }
  }
  throw new Error("no Chromium found; set CHROMIUM=/path/to/chrome");
}

/** The server binary in target/<profile>. */
export function serverBin(profile: "release" | "debug" = "release"): string {
  return path.join(ROOT, "target", profile, process.platform === "win32" ? "ultragecko.exe" : "ultragecko");
}

/**
 * Sets the automation flag in pages of this context before their scripts run (simulated
 * phones; the game window gets it from the shell's `--automation` instead).
 */
export const AUTOMATION_INIT = "globalThis.__ugAutomation = true;";

export async function automate(context: BrowserContext): Promise<void> {
  await context.addInitScript(AUTOMATION_INIT);
}

/**
 * The game window of a shell launched with `--automation` (the shell then loads the UI with
 * `?automation=1`, which enables the test hooks from the first script on).
 */
export async function gameWindow(app: ElectronApplication, timeoutMs = 60_000): Promise<Page> {
  const page = await app.firstWindow();
  const end = Date.now() + timeoutMs;
  while (!/^https?:/.test(page.url())) {
    if (Date.now() > end) throw new Error(`the game window did not load (${page.url()})`);
    await sleep(50);
  }
  if (new URL(page.url()).searchParams.get("automation") !== "1") {
    throw new Error(`the game window has no test hooks (${page.url()}): launch the shell with --automation`);
  }
  await page.waitForLoadState("domcontentloaded");
  return page;
}

/** The first input of Chromium's fake microphones (`--use-fake-device-for-media-stream`). */
export const FAKE_MIC = "local:Fake Default Audio Input#L";

/**
 * Settings with one player in a fresh data dir: without any the game starts on the
 * microphones (smoke.mts checks that), the suites start on song select. Existing settings
 * are left alone.
 */
export function seedPlayer(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, "settings.json");
  if (existsSync(file)) return;
  const mic = { player: true, name: "Player 1", difficulty: "medium", label: "Fake Default Audio Input · Left", offsetMs: 0, calibration: null };
  writeFileSync(file, JSON.stringify({ version: 2, mics: { [FAKE_MIC]: mic }, micsConfigured: true }));
}

/** [name, mic key (null: an unscored lane), difficulty] */
export type TestSinger = readonly [name: string, mic: string | null, difficulty: string];

/**
 * Every song started from now on (until a reload) is sung by exactly these singers and
 * nobody is asked. Unlike the game's own singers, several may share a mic or have none.
 * (Evaluated as text: soak.mts has no Playwright page, only something that takes that.)
 */
export async function setSingers(page: { evaluate(js: string): Promise<unknown> }, singers: readonly TestSinger[]): Promise<void> {
  const inPage = async (list: readonly TestSinger[]) => {
    type Sing = (id: string, opts?: object, ...rest: unknown[]) => unknown;
    const w = window as unknown as {
      ugSettings: {
        value: { mics: Record<string, { player: boolean; label: string }> };
        setPlayer(key: string, label: string, player: boolean): void;
        updateMic(key: string, label: string, patch: object): void;
      };
      ugMics(): { info(key: string): { label: string } | undefined; openAssigned(): Promise<void> };
      ugApp: { sing: Sing };
      __sing?: Sing;
    };
    // Only their inputs are open, as in the game (without any mic, the players stay as they
    // are: with none the game would start on the microphones after a reload).
    for (const [key, m] of Object.entries(w.ugSettings.value.mics)) {
      if (list.some((s) => s[1]) && m.player && !list.some((s) => s[1] === key)) w.ugSettings.setPlayer(key, m.label, false);
    }
    for (const [name, key, difficulty] of list) {
      if (!key) continue;
      const label = w.ugMics().info(key)?.label ?? key;
      w.ugSettings.setPlayer(key, label, true);
      w.ugSettings.updateMic(key, label, { name, difficulty });
    }
    const singers = list.map(([name, key, difficulty], slot) => ({ slot, key, name, difficulty }));
    const sing = (w.__sing ??= w.ugApp.sing.bind(w.ugApp));
    w.ugApp.sing = (id, opts = {}, ...rest) => sing(id, { singers, ...opts }, ...rest);
    await w.ugMics().openAssigned();
  };
  await page.evaluate(`(${inPage})(${JSON.stringify(singers)})`);
}

/**
 * Closes a launched shell the way a user quits (playwright's close calls `app.quit()`); the
 * shell stops its server and exits within a few seconds. Should it still run after
 * `timeoutMs` (a regression: a dialog, a hung shutdown), it is killed, so no test leaves a
 * game (or its server: it exits when the shell's pipe closes) running, and that counts as a
 * failed check.
 */
export async function closeApp(app: ElectronApplication, timeoutMs = 10_000): Promise<void> {
  const proc = app.process();
  const t0 = Date.now();
  const exited = new Promise<void>((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once("exit", () => r())));
  // What the shell says while quitting (shown if it does not exit in time).
  const said: string[] = [];
  const keep = (d: Buffer) => said.push(...d.toString().split("\n").filter((l) => l.trim()).map((l) => `${Date.now() - t0} ms: ${l.slice(0, 300)}`));
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  await Promise.race([app.close().catch(() => {}), sleep(timeoutMs)]);
  if (await Promise.race([exited.then(() => true), sleep(Math.max(0, timeoutMs - (Date.now() - t0))).then(() => false)])) {
    const ms = Date.now() - t0;
    if (ms > 5000) console.log(`      note: the app took ${ms} ms to exit`);
    return;
  }
  check(false, `the app exits by itself when closed (still running after ${Date.now() - t0} ms; killed)`, said.slice(-20).join("\n"));
  proc.kill("SIGKILL");
  await Promise.race([exited, sleep(5000)]);
}
