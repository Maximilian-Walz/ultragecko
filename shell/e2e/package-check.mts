/**
 * Checks a packaged build (AppImage, linux-unpacked/ultragecko, an installed ultragecko.exe)
 * the way a release is tested by hand, in about half a minute:
 *
 *   node e2e/package-check.mts --app shell/release/ultragecko-0.1.0-x86_64.AppImage [--library DIR]
 *
 *  - it starts with a throwaway --data-dir and the demo library (default) and lists the songs
 *    (time from launch to the first song grid is reported);
 *  - the server it runs is the bundled one and reports the version of the package;
 *  - a song starts (the sing screen plays);
 *  - the phone page answers on the HTTPS port;
 *  - closing the window quits the app and its server within a few seconds, leaving no process;
 *  - nothing was written next to the app (only to the data directory).
 *
 * The full suites run against a packaged build too: `node e2e/smoke.mts --app PATH`.
 */
import { _electron as electron } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, closeApp, failureCount, gameLaunch, gameWindow, library, opt, seedPlayer, SHELL_DIR, sleep, waitFor } from "./lib.mts";

const appPath = opt("app");
if (!appPath) {
  console.error("usage: node e2e/package-check.mts --app PATH [--library DIR]");
  process.exit(2);
}
const app = path.resolve(appPath);
const lib = library().dir;
const version = (JSON.parse(readFileSync(path.join(SHELL_DIR, "package.json"), "utf8")) as { version: string }).version;

/** Names, sizes and times of everything in `dir` (not recursive into the app's own folder for unpacked builds). */
function listing(dir: string): string {
  return readdirSync(dir)
    .sort()
    .map((f) => {
      const s = statSync(path.join(dir, f));
      return `${f} ${s.size} ${s.mtimeMs}`;
    })
    .join("\n");
}

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    // The phone certificate is self-signed (phones accept it once).
    https
      .get(url, { rejectUnauthorized: false }, (res) => {
        let body = "";
        res.on("data", (d: Buffer) => (body += d.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on("error", reject);
  });
}

const size = statSync(app).isFile() ? statSync(app).size : 0;
if (size) console.log(`${path.basename(app)}: ${(size / 1024 / 1024).toFixed(1)} MiB`);
const nextToApp = path.dirname(app);
const before = listing(nextToApp);
const dataDir = mkdtempSync(path.join(tmpdir(), "ug-package-check-"));
seedPlayer(dataDir);

const t0 = performance.now();
const handle = await electron.launch({
  ...gameLaunch(["--automation", "--library", lib, "--data-dir", dataDir, "--inactive", "--window-size=1280x720", "--use-fake-device-for-media-stream"]),
  timeout: 60_000,
});
try {
  const page = await gameWindow(handle);
  page.on("pageerror", (e) => check(false, "no page exception", e.message));
  const songs = await waitFor<number>(page, `performance.getEntriesByName('ug:grid').length > 0 && window.ugApp?.select.list?.total`, 60_000);
  const ms = performance.now() - t0;
  check(!!songs && songs > 0, `songs listed (${songs}); first song grid ${(ms / 1000).toFixed(1)} s after launch`, songs ?? "none");

  // The server's command line (its process runs with this test's --data-dir).
  const bundled =
    process.platform === "win32"
      ? ""
      : (execFileSync("pgrep", ["-af", `serve .*--data-dir ${dataDir}`], { encoding: "utf8" }).split(" ")[1] ?? "");
  if (process.platform !== "win32") check(/resources[\\/]ultragecko$/.test(bundled), "the bundled server runs", bundled);
  const appVersion = await handle.evaluate(({ app: a }) => a.getVersion());
  check(appVersion === version, `the app reports version ${version}`, appVersion);

  // The phone URL as the game shows it (QR code, queue card).
  const phoneUrl = await waitFor<string>(page, "window.ugMics?.().phones.phoneUrl", 10_000);
  const port = phoneUrl ? new URL(phoneUrl).port || "443" : null;
  const phone = port ? await get(`https://127.0.0.1:${port}/mic`).catch((e: unknown) => ({ status: 0, body: String(e) })) : null;
  check(!!phone && phone.status === 200 && /<html/i.test(phone.body), `the phone page answers on HTTPS port ${port}`, phone ? phone.status : "the game shows no phone URL");

  // Sing the focused song for a moment.
  await waitFor(page, "!document.querySelector('.intro')", 8000);
  // The game starts on the search field with nothing selected: ↓ moves onto the first song.
  await page.keyboard.press("ArrowDown");
  await waitFor(page, "window.ugApp.select.zone === 'grid'", 5000);
  await page.keyboard.press("Enter");
  const singing = await waitFor(page, `window.ugApp.current?.el.classList.contains('sing') && document.querySelector('.sing')`, 20_000);
  check(!!singing, "a song starts (sing screen)");
  await sleep(4000);
  const pageErrors = await page.evaluate("document.querySelector('.app-notice')?.textContent ?? null");
  check(pageErrors === null, "no error banner", pageErrors);
} finally {
  const tq = performance.now();
  await closeApp(handle);
  console.log(`      quit took ${Math.round(performance.now() - tq)} ms`);
}
await sleep(500);
const left = (() => {
  try {
    return execFileSync("pgrep", ["-af", dataDir], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
})();
if (process.platform !== "win32") check(left === "", "no process of the app is left", left);
check(listing(nextToApp) === before, "nothing was written next to the app", nextToApp);
const written = readdirSync(dataDir).sort();
check(written.includes("settings.json") || written.includes("certs"), "the data directory was used", written);
rmSync(dataDir, { recursive: true, force: true });

const failures = failureCount();
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
