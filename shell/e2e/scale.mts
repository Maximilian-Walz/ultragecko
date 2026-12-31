/**
 * Song select with a large library: scrolls through the grid with the keyboard and the mouse
 * wheel and reports frame times and DOM size. Holding ↓/↑ (real key-repeat events) must keep
 * the focused tile inside the viewport on every frame.
 *
 *   node e2e/scale.mts --library /path/to/big/library [--shots DIR]
 *   node e2e/scale.mts --generate 5000 --from /path/to/Songs [--shots DIR]
 *
 * --generate N builds a temporary library of N songs from the songs in --from: per song a
 * folder with symlinks to one real song's audio and cover and a copy of its .txt with a new
 * artist/title (no video). The source library is only read.
 */
import { _electron as electron } from "playwright-core";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { holdKey } from "./hold-scroll.mts";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { gameWindow, seedPlayer } from "./lib.mts";

const require = createRequire(import.meta.url);
const SHELL_DIR = path.resolve(import.meta.dirname, "..");
const opt = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(ok: boolean, what: string, detail: unknown = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail !== "" ? `  (${JSON.stringify(detail)})` : ""}`);
  if (!ok) failures++;
}

function generate(n: number, from: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "ug-scale-lib-"));
  const sources: { dir: string; txt: string; files: string[] }[] = [];
  for (const d of readdirSync(from, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = path.join(from, d.name);
    const files = readdirSync(dir);
    const txt = files.find((f) => /\.txt$/i.test(f));
    if (txt) sources.push({ dir, txt, files });
  }
  if (!sources.length) throw new Error(`${from}: no songs`);
  const words = ["golden", "river", "night", "fire", "summer", "heart", "electric", "blue", "dancing", "storm", "neon", "paper", "silver", "wild", "midnight", "ocean"];
  for (let i = 0; i < n; i++) {
    const src = sources[i % sources.length];
    const artist = `${words[i % 16]} ${words[(i >> 4) % 16]} band ${i}`;
    const title = `${words[(i * 7) % 16]} ${words[(i * 3 + 5) % 16]} ${i}`;
    const dir = path.join(root, `${artist} - ${title}`);
    mkdirSync(dir);
    for (const f of src.files) {
      if (/\.(mp3|m4a|ogg|opus|flac|wav|jpe?g|png)$/i.test(f)) symlinkSync(path.join(src.dir, f), path.join(dir, f));
    }
    const text = readFileSync(path.join(src.dir, src.txt), "latin1")
      .replace(/^#ARTIST:.*$/im, `#ARTIST:${artist}`)
      .replace(/^#TITLE:.*$/im, `#TITLE:${title}`)
      .replace(/^#VIDEO:.*\r?\n/im, "");
    writeFileSync(path.join(dir, src.txt), text, "latin1");
  }
  console.log(`generated ${n} songs in ${root}`);
  return root;
}

const genCount = opt("generate");
const library = genCount ? generate(Number(genCount), path.resolve(opt("from") ?? "")) : opt("library");
if (!library) throw new Error("--library or --generate N --from DIR required");

const dataDir = mkdtempSync(path.join(tmpdir(), "ug-scale-"));
seedPlayer(dataDir);
const app = await electron.launch({
  executablePath: require("electron") as unknown as string,
  args: [SHELL_DIR, "--automation", "--library", path.resolve(library), "--data-dir", dataDir, "--inactive", "--window-size=1280x720"],
  cwd: SHELL_DIR,
  timeout: 120_000,
});
try {
  const page = await gameWindow(app);
  const t0 = Date.now();
  for (;;) {
    const c = await page.evaluate("document.querySelector('.song-count')?.textContent").catch(() => null);
    const scanning = await page.evaluate("fetch('/api/v1/scan').then(r => r.json()).then(s => s.running)").catch(() => true);
    if (!scanning && c && /^\d+ songs$/.test(String(c))) {
      console.log(`list: ${c} after ${Date.now() - t0} ms`);
      break;
    }
    await sleep(250);
  }
  await sleep(2000);
  const measure = async (label: string, act: () => Promise<void>) => {
    // One sampling loop per measurement (a run id stops the previous one).
    await page.evaluate(`(() => { const run = window.__ftRun = (window.__ftRun || 0) + 1; window.__ft = []; let last = 0;
      (function f(t) { if (window.__ftRun !== run) return; if (last) window.__ft.push(t - last); last = t; requestAnimationFrame(f); })(performance.now()); })()`);
    await act();
    const r = (await page.evaluate(`(() => { const a = window.__ft.slice(1).sort((x, y) => x - y); window.__ftRun++; const q = p => a[Math.min(a.length - 1, Math.floor(p * a.length))];
      return { frames: a.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: a[a.length - 1], over25: a.filter(x => x > 25).length,
        tiles: document.querySelectorAll('.tile').length, focus: window.ugApp.select.focusIndex } })()`)) as Record<string, number>;
    console.log(label, JSON.stringify(r));
  };
  // Holding a key: real key-repeat events; the focus must never leave the view.
  for (const [key, ms] of [["ArrowDown", 6000], ["ArrowUp", 3000], ["ArrowRight", 3000]] as const) {
    const r = await holdKey(page, key, ms);
    console.log(`hold ${key} ${ms / 1000} s:`, JSON.stringify(r));
    check(r.outside === 0 && r.settled, `holding ${key}: focused tile inside the viewport on every frame (${r.frames} frames)`, { outside: r.outside, worstPx: r.worstPx, focus: [r.focusFrom, r.focusTo] });
    check(r.focusTo !== r.focusFrom, `holding ${key} moves the focus`, [r.focusFrom, r.focusTo]);
  }
  await page.keyboard.press("Home");
  await sleep(500);
  await measure("press ArrowDown 120x (separate presses, 30/s)", async () => {
    for (let i = 0; i < 120; i++) {
      await page.keyboard.press("ArrowDown");
      await sleep(33);
    }
  });
  await measure("PageDown x40", async () => {
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("PageDown");
      await sleep(100);
    }
  });
  await measure("End, then Home", async () => {
    await page.keyboard.press("End");
    await sleep(1500);
    await page.keyboard.press("Home");
    await sleep(1500);
  });
  await page.mouse.move(400, 400);
  await measure("mouse wheel 3 s", async () => {
    for (let i = 0; i < 60; i++) {
      await page.mouse.wheel(0, 400);
      await sleep(50);
    }
  });
  await measure("type-to-search 'golden river'", async () => {
    await page.keyboard.type("golden river", { delay: 60 });
    await sleep(1500);
  });
  console.log("search result:", await page.evaluate("document.querySelector('.song-count')?.textContent"));
  const shots = opt("shots");
  if (shots) await page.screenshot({ path: path.join(shots, "scale-search.png") });
} finally {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  if (genCount) rmSync(library, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
