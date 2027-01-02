/**
 * End-to-end test of the song folder as a feature: the real server and game UI in Electron,
 * with small generated libraries in a temporary directory (no real library needed).
 *
 *   node e2e/library-e2e.mts [--shots DIR]
 *
 * Needs the built server, UI and shell (see CONTRIBUTING.md). The native folder dialog is replaced by
 * ULTRAGECKO_TEST_FOLDER_PICK (a file holding the path "chosen"; empty: cancelled).
 *
 * Checks:
 *  1. First start without a library: "Choose your song folder" (no song list), the library
 *     API answers no_library; cancelling keeps the screen, a file is refused with the reason,
 *     a folder opens the song select with its songs and is saved (library.json).
 *  2. The saved folder is missing (drive not connected): the same screen with the reason and
 *     "Try again"; trying while still missing keeps it, trying after the folder appeared
 *     opens the song select.
 *  3. Settings → Library: folder (Enter on it switches to another library at
 *     once; song select follows, queued songs not in the new library are dropped),
 *     Rescan now finds a song added meanwhile. Removed settings are gone; Preview results
 *     and Preview sounds sit in Advanced at the end.
 *  4. Song select while a scan runs (a generated library of a few thousand songs, so the
 *     scan lasts long enough): list refreshes keep the focused song where it is on screen,
 *     never jump to the first song, never take the focus from the toolbar; once the scan
 *     ends the list is complete and the focus is still on the same song.
 *  5. A real library (`--library DIR`, only read; default: the generated demo library):
 *     opens from library.json, every indexed song is listed.
 *  5b. The library overview (Settings → Library): a library with one of every problem and a
 *     guest's request; every list's count and reasons, Enter shows the file (showItemInFolder
 *     stubbed), a request can be ticked off, and a rescan empties a list whose cause is gone.
 *  6. "Update available" on song select (shell/src/update-check.ts): not shown without an update
 *     (the other sections run without one, so the check stays off), shown for a newer release
 *     given through ULTRAGECKO_TEST_LATEST_VERSION, hidden while Settings → Updates
 *     is Off, Ctrl+U opens the fixed releases page (openExternal stubbed). Against a local
 *     releases API (ULTRAGECKO_TEST_UPDATE_API): a plain GET with the generic User-Agent, the
 *     asked again at every start; an error answer, a closed port or an older release show nothing.
 *
 *   --app PATH runs a packaged build instead of this checkout's shell (lib.mts gameLaunch).
 */
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, closeApp, failureCount, gameLaunch, gameWindow, library, opt, ROOT, seedPlayer, sleep, until, waitFor } from "./lib.mts";

const shots = path.resolve(opt("shots", path.join(ROOT, "testdata/generated/library-e2e-shots"))!);
mkdirSync(shots, { recursive: true });
const realLibrary = library().dir;
/** Songs in the generated library of section 4. */
const BIG = Number(opt("big", "600"));

async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(shots, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(`      screenshot ${file}`);
}

const screenName = `[...(document.querySelector('#app > .screen')?.classList ?? [])].find((c) => c !== 'screen' && c !== 'entering')`;
const countText = `document.querySelector('.song-count')?.textContent`;
/** The start splash (the wordmark striking on) is over. */
const noSplash = "!document.querySelector('.intro')";
const picker = `(() => { const s = document.querySelector('#app > .screen.library'); if (!s) return null;
  return { title: s.querySelector('.library-title')?.textContent, lead: s.querySelector('.library-lead')?.textContent,
    problem: s.querySelector('.library-problem:not([hidden]) h2')?.textContent ?? null,
    reason: s.querySelector('.library-problem:not([hidden]) .library-reason')?.textContent ?? null,
    choices: [...s.querySelectorAll('.library-choices .menu-item')].map((e) => e.textContent),
    focused: s.querySelector('.library-choices .menu-item.focused')?.textContent }; })()`;
type Picker = { title: string; lead: string; problem: string | null; reason: string | null; choices: string[]; focused: string };
const rows = `[...document.querySelectorAll('.settings-row')].map((r) => ({ group: r.dataset.group ?? null,
  label: r.querySelector('.settings-label').textContent, value: r.querySelector('.value-text').textContent,
  focused: r.classList.contains('focused') }))`;
type Row = { group: string | null; label: string; value: string; focused: boolean };

// --- fixtures -------------------------------------------------------------------------------

const work = mkdtempSync(path.join(tmpdir(), "ug-library-e2e-"));
const dataDir = path.join(work, "data");
const pickFile = path.join(work, "pick.txt");
const audio = path.join(work, "tone.mp3");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=4", "-c:a", "libmp3lame", "-b:a", "64k", audio]);

function song(root: string, folder: string, artist: string, title: string): void {
  const dir = path.join(root, folder);
  mkdirSync(dir, { recursive: true });
  copyFileSync(audio, path.join(dir, "song.mp3"));
  writeFileSync(
    path.join(dir, `${artist} - ${title}.txt`),
    `#TITLE:${title}\n#ARTIST:${artist}\n#MP3:song.mp3\n#BPM:120\n#GAP:500\n: 0 4 60 la \n: 8 4 62 la \n- 16\n: 20 4 64 la \nE\n`,
  );
}
const libA = path.join(work, "Songs A");
song(libA, "a1", "Alpha", "Only In A");
song(libA, "shared", "Both", "Shared Song");
const libB = path.join(work, "Songs B");
song(libB, "b1", "Bravo", "Only In B");
song(libB, "b2", "Bravo", "Second In B");
song(libB, "shared copy", "Both", "Shared Song");
const libMissing = path.join(work, "USB stick", "Karaoke");
const pick = (p: string) => writeFileSync(pickFile, p);
const saved = () => {
  try {
    return (JSON.parse(readFileSync(path.join(dataDir, "library.json"), "utf8")) as { path: string }).path;
  } catch {
    return null;
  }
};

async function launch(data = dataDir, env: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page }> {
  seedPlayer(data);
  const app = await electron.launch({
    ...gameLaunch(["--automation", "--data-dir", data, "--inactive", "--window-size=1280x720"]),
    env: { ...process.env, ULTRAGECKO_TEST_FOLDER_PICK: pickFile, ...env } as Record<string, string>,
    timeout: 60_000,
  });
  const page = await gameWindow(app);
  page.on("pageerror", (e) => check(false, "no page exception", e.message));
  return { app, page };
}

async function press(page: Page, key: string, times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    await page.keyboard.press(key);
    await sleep(80);
  }
}

// --- 1. first start ------------------------------------------------------------------------

async function firstStart(): Promise<void> {
  pick("");
  const { app, page } = await launch();
  try {
    const p = await waitFor<Picker>(page, picker, 20_000);
    check(!!p && p.title === "Choose your song folder" && /UltraStar/.test(p.lead) && /\.txt/.test(p.lead), "first start: Choose your song folder, with what kind of folder", p);
    check(!!p && p.problem === null && JSON.stringify(p.choices) === JSON.stringify(["Choose folder…", "Quit"]), "no problem shown; choices Choose folder… and Quit", p?.choices);
    const api = (await page.evaluate("fetch('/api/v1/songs').then(r => r.status)")) as number;
    check(api === 503 && !(await page.evaluate("document.querySelector('.song-count')")), "no song list (library API: 503)", api);
    await waitFor(page, noSplash, 8000); // the start splash
    await shot(page, "first-start");

    await press(page, "Enter"); // dialog cancelled
    await sleep(600);
    check((await page.evaluate(screenName)) === "library", "cancelling the dialog keeps the screen");

    pick(audio);
    await press(page, "Enter");
    const refused = await waitFor<Picker>(page, `(() => { const p = ${picker}; return p?.problem ? p : null; })()`, 5000);
    check(!!refused && refused.problem === "Can't use that folder" && /not a folder/.test(refused.reason ?? ""), "a file is refused with the reason", refused);

    pick(libA);
    await press(page, "Enter");
    const count = await waitFor<string>(page, `${screenName} === 'select' && ${countText} === '2 songs' && ${countText}`, 20_000);
    check(count === "2 songs", "choosing a folder opens the song select with its songs", count);
    check(saved() === libA, "the folder is saved for this device", saved());
  } finally {
    await closeApp(app);
  }
}

// --- 2. missing folder ---------------------------------------------------------------------

async function missingFolder(): Promise<void> {
  writeFileSync(path.join(dataDir, "library.json"), JSON.stringify({ path: libMissing }));
  const { app, page } = await launch();
  try {
    const p = await waitFor<Picker>(page, `(() => { const p = ${picker}; return p?.problem ? p : null; })()`, 20_000);
    check(
      !!p && p.problem === "Can't open your song folder" && /Karaoke is not there/.test(p.reason ?? "") && p.choices[0] === "Try again" && p.focused === "Try again",
      "missing folder: the same screen with the reason, Try again first",
      p,
    );
    check(!!p?.reason?.includes(libMissing), "the missing folder's path is named", p?.reason);
    await waitFor(page, noSplash, 8000);
    await shot(page, "missing-folder");

    await press(page, "Enter"); // still missing
    await sleep(800);
    const still = (await page.evaluate(picker)) as Picker | null;
    check(!!still && still.problem === "Can't open your song folder", "Try again while still missing keeps the screen", still?.problem);

    song(libMissing, "x", "Xray", "Plugged In");
    await press(page, "Enter");
    const count = await waitFor<string>(page, `${screenName} === 'select' && ${countText} === '1 song' && ${countText}`, 20_000);
    check(count === "1 song", "Try again after the folder appeared opens the song select", count);
    check(saved() === libMissing, "the saved folder is unchanged", saved());
  } finally {
    await closeApp(app);
  }
}

// --- 3. Settings → Library -------------------------------------------------------------------

async function changeInSettings(): Promise<void> {
  writeFileSync(path.join(dataDir, "library.json"), JSON.stringify({ path: libA }));
  const { app, page } = await launch();
  try {
    const ok = await waitFor(page, `${screenName} === 'select' && ${countText} === '2 songs'`, 20_000);
    check(!!ok, "saved folder A opens directly");
    // Two queued songs: one only in A, one in both libraries.
    const ids = (await page.evaluate(`fetch('/api/v1/songs?sort=title').then(r => r.json()).then(j => Object.fromEntries(j.items.map(s => [s.title, s.id])))`)) as Record<string, string>;
    for (const t of ["Only In A", "Shared Song"]) {
      await page.evaluate(`fetch('/api/v1/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ song_id: ${JSON.stringify(ids[t])} }) })`);
    }
    check(!!(await waitFor(page, `fetch('/api/v1/queue').then(r => r.json()).then(v => v.entries.length === 2)`, 5000)), "two songs queued");
    await waitFor(page, noSplash, 8000);
    await press(page, "F10");
    const r0 = await waitFor<Row[]>(page, `(() => { const r = ${rows}; return r[1]?.value === '2 songs' ? r : null; })()`, 8000);
    check(
      !!r0 && r0[0].group === "Library" && r0[0].label === "Song folder" && r0[0].value.endsWith("Songs A") && r0[1].label === "Songs" &&
        r0[2].label === "Rescan now" && !r0.some((r) => r.label === "Change folder"),
      "Settings starts with Library: folder (Enter changes it), song count, Rescan now",
      r0?.slice(0, 3),
    );
    const labels = (r0 ?? []).map((r) => r.label);
    check(!labels.some((l) => ["Atmosphere", "Sync overlay", "Players", "Encouraging lines", "Preview geckos"].includes(l)), "removed settings are gone", labels);
    const adv = (r0 ?? []).slice(-3);
    check(
      adv[0]?.group === "Advanced" && adv[0].label === "Updates" && adv[0].value === "Only tell me" && adv[1]?.label === "Preview results" && adv[2]?.label === "Preview sounds",
      "Advanced at the end: Updates (a copy run from source only tells), Preview results and sounds",
      adv,
    );
    await shot(page, "settings-library");

    pick(libB);
    await press(page, "Enter"); // on "Song folder"
    const r1 = await waitFor<Row[]>(page, `(() => { const r = ${rows}; return r[0].value.endsWith('Songs B') && r[1].value === '3 songs' ? r : null; })()`, 20_000);
    check(!!r1, "Enter on Song folder switches to library B at once (folder and count)", r1?.slice(0, 2));
    check(saved() === libB, "the new folder is saved", saved());
    const queue = await waitFor<string[]>(
      page,
      `fetch('/api/v1/queue').then(r => r.json()).then(v => v.entries.length === 1 ? v.entries.map(e => e.song.title) : null)`,
      10_000,
    );
    check(JSON.stringify(queue) === JSON.stringify(["Shared Song"]), "the queue keeps only songs the new library has", queue);
    await shot(page, "settings-library-switched");

    // Rescan now finds a song added meanwhile.
    song(libB, "b3", "Bravo", "Added Later");
    await press(page, "ArrowDown", 2);
    await press(page, "Enter");
    const r2 = await waitFor<Row[]>(page, `(() => { const r = ${rows}; return r[1].value === '4 songs' ? r : null; })()`, 20_000);
    check(!!r2, "Rescan now finds the added song", r2?.[1]);

    await press(page, "Escape");
    const titles = await waitFor<string>(
      page,
      `${screenName} === 'select' && ${countText} === '4 songs' && [...document.querySelectorAll('.tile .tile-title')].map(e => e.textContent).sort().join('|')`,
      10_000,
    );
    check(!!titles && titles.includes("Only In B") && !titles.includes("Only In A"), "song select shows library B", titles);
    check((await page.evaluate(updateNote)) === null, "no update note without a newer release (a test run never asks GitHub)");
  } finally {
    await closeApp(app);
  }
}

// --- 4. song select during a scan ----------------------------------------------------------

/**
 * Songs `from`..`to` (hard links to one tone) with artists in scrambled order, so each batch
 * lands all over the list sorted by artist.
 */
function addSongs(root: string, from: number, to: number): void {
  for (let i = from; i < to; i++) {
    const artist = `Scan Artist ${String((i * 7919) % 100003).padStart(6, "0")}`;
    const dir = path.join(root, `${String(i).padStart(5, "0")} ${artist}`);
    mkdirSync(dir, { recursive: true });
    linkSync(audio, path.join(dir, "song.mp3"));
    writeFileSync(path.join(dir, "song.txt"), `#TITLE:Tune ${i}\n#ARTIST:${artist}\n#MP3:song.mp3\n#BPM:120\n#GAP:500\n: 0 4 60 la \n: 8 4 62 la \nE\n`);
  }
}

/**
 * A long first scan, as with a big library on a slow disk. The real scan is far too fast
 * here (tens of thousands of songs per second from the page cache), so the test makes one:
 * the game is told a scan is running (GET /api/v1/scan answers running) from its start
 * until the test ends it, while songs are added to the folder in batches and the server
 * rescans after each, so the list grows like during a real first scan.
 */
async function scanInProgress(): Promise<void> {
  const big = path.join(work, "Big library");
  addSongs(big, 0, BIG);
  const dir = path.join(work, "data-scan");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "library.json"), JSON.stringify({ path: big }));
  let fakeScan = true;
  const startedAt = Math.floor(Date.now() / 1000);
  const app = await electron.launch({
    ...gameLaunch(["--automation", "--data-dir", (seedPlayer(dir), dir), "--inactive", "--window-size=1280x720"]),
    timeout: 60_000,
  });
  const page = await gameWindow(app);
  // On the page, not the context: a context route set up while the Electron window comes up
  // sometimes never applies to it (measured: no request intercepted in 2 of 30 runs).
  await page.route("**/api/v1/scan", (route) => {
    if (!fakeScan || route.request().method() !== "GET") return route.continue();
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ running: true, phase: "writing", started_at: startedAt, files_found: 0, to_parse: 0, parsed: 0, last: null, last_error: null }),
    });
  });
  // The page has loaded (and asked for the scan status) before the route was in place: the
  // real, finished scan ends song select's polling. Load it again, so that every status it
  // sees is the faked one. Not before the shell's own load has finished: a reload aborts
  // that, and the shell gives up.
  await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => !w.webContents.isLoading())), "the game window loaded");
  await page.reload();
  const faked = (await page.evaluate("fetch('/api/v1/scan').then((r) => r.json()).then((s) => s.running)")) as boolean;
  if (!check(faked, "the game sees a scan running (faked)")) {
    await closeApp(app);
    return;
  }
  page.on("pageerror", (e) => check(false, "no page exception", e.message));
  const sel = "window.ugApp.select";
  const origin = new URL(page.url()).origin;
  let added = BIG;
  /** One more batch of songs on disk, then a real rescan (the scan "finds" them). */
  const grow = async (n: number) => {
    addSongs(big, added, added + n);
    added += n;
    await fetch(`${origin}/api/v1/scan`, { method: "POST" });
  };
  // Focused song, its tile's position on screen and the zone.
  const where = `(() => { const s = ${sel}; const f = s.focused(); const t = document.querySelector('.tile.focused');
    const sc = document.querySelector('.grid-scroller'); const r = t?.getBoundingClientRect(); const v = sc.getBoundingClientRect();
    return { id: f?.id ?? null, i: s.focusIndex, zone: s.zone, total: s.list.total, top: r ? Math.round(r.top) : null,
      inView: !!r && r.top >= v.top - 1 && r.bottom <= v.bottom + 1, scrollTop: Math.round(sc.scrollTop),
      tool: document.querySelector('.select-bar .tool.focused')?.textContent ?? null }; })()`;
  type Where = { id: string | null; i: number; zone: string; total: number; top: number | null; inView: boolean; scrollTop: number; tool: string | null };
  /** Adds songs until song select swapped in a refreshed (longer) list. */
  const nextRefresh = async (what: string): Promise<boolean> => {
    const before = (await page.evaluate(`window.__list = ${sel}.list; ${sel}.list.total`)) as number;
    await grow(120);
    const ok = await waitFor(page, `${sel}.list !== window.__list && ${sel}.list.loaded && ${sel}.list.total > ${before}`, 15_000);
    return check(!!ok, `the list refreshes during the scan (${what})`);
  };
  try {
    const first = await waitFor<number>(page, `${screenName} === 'select' && ${sel}.list?.loaded && ${sel}.list.total > 0 && ${sel}.list.total`, 60_000);
    if (!check(!!first, "song select shows the first songs while the scan runs", first)) return;
    // Keys sent before the window is shown (it is shown, without focus, once it has painted:
    // main.ts) are lost, and the list may well be there before that.
    await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())), "the game window is shown");
    // At start the search field has the focus and nothing is selected; a refresh during the
    // scan keeps it that way (no song selected, nothing previews).
    const s0 = (await page.evaluate(where)) as Where;
    await nextRefresh("search field");
    await sleep(300);
    const s1 = (await page.evaluate(where)) as Where;
    const quiet = (await page.evaluate(`${sel}.preview.playingId`)) as string | null;
    check(s0.zone === "toolbar" && s0.i === -1 && s1.zone === "toolbar" && s1.i === -1 && s1.id === null && quiet === null,
      "at start the search field is focused with no song selected, also after a refresh", { s0, s1, quiet });
    // Deep into the list: ↓ into it, two screens down, three to the right.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("PageDown");
    await page.keyboard.press("PageDown");
    for (let k = 0; k < 3; k++) await page.keyboard.press("ArrowRight");
    // The scroll animation runs on animation frames: wait until it has settled.
    await waitFor(page, `(() => { const w = ${where}; return w.scrollTop > 0 && w.inView; })()`, 10_000);
    await sleep(400);
    const w0 = (await page.evaluate(where)) as Where;
    check(w0.i > 0 && w0.scrollTop > 0 && w0.inView, "focus moved deep into the list", w0);
    for (let k = 0; k < 2; k++) {
      if (!(await nextRefresh(`grid, ${k + 1}`))) break;
      await sleep(300);
      const w = (await page.evaluate(where)) as Where;
      check(w.id === w0.id && w.zone === "grid" && w.inView && w.top !== null && w0.top !== null && Math.abs(w.top - w0.top) <= 2 && w.scrollTop > 0,
        `refresh ${k + 1}: same song focused, same place on screen (no jump to the first song)`, { before: w0, after: w });
    }
    // The toolbar keeps the focus through a refresh.
    await page.keyboard.press("Escape");
    await sleep(300);
    const t0 = (await page.evaluate(where)) as Where;
    await nextRefresh("toolbar");
    await sleep(300);
    const t1 = (await page.evaluate(where)) as Where;
    check(t0.zone === "toolbar" && t1.zone === "toolbar" && t1.tool === t0.tool && t1.id === w0.id, "a refresh does not take the focus from the toolbar", { t0, t1 });
    await page.keyboard.press("Escape");
    // Scan end: one more refresh, the full list, the same song.
    await grow(120);
    await sleep(1500);
    fakeScan = false;
    const done = await waitFor<Where>(
      page,
      `fetch('/api/v1/songs?limit=1').then(r => r.json()).then(j => { const w = ${where}; return w.total === j.total ? w : null; })`,
      30_000,
    );
    check(!!done && done.total === added && done.id === w0.id && done.zone === "grid" && done.inView, "after the scan: every song listed, the same song still focused", { done, want: added });
    await shot(page, "scan-in-progress-end");
  } finally {
    await closeApp(app);
  }
}

// --- 5. a real library ------------------------------------------------------------------------

async function realLibraryOpens(): Promise<void> {
  const dir = path.join(work, "data-real");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "library.json"), JSON.stringify({ path: realLibrary }));
  const { app, page } = await launch(dir);
  try {
    const n = await waitFor<number>(
      page,
      `Promise.all([fetch('/api/v1/scan').then(r => r.json()), fetch('/api/v1/songs?limit=1').then(r => r.json())]).then(([s, j]) =>
        !s.running && j.total > 0 && ${screenName} === 'select' && ${countText} === j.total + (j.total === 1 ? ' song' : ' songs') && j.total)`,
      300_000,
    );
    check(!!n, `${realLibrary}: every indexed song is listed`, n);
    const tiles = (await page.evaluate("document.querySelectorAll('.tile[data-id]:not([data-id=\"\"])').length")) as number;
    check(tiles > 0, "the grid shows tiles", tiles);
  } finally {
    await closeApp(app);
  }
}

// --- 5b. the library overview --------------------------------------------------------------

async function overview(): Promise<void> {
  const lib = path.join(work, "Songs with problems");
  song(lib, "fine", "Fine", "All Good");
  song(lib, "silent", "Broken", "No Audio");
  rmSync(path.join(lib, "silent", "song.mp3"));
  song(lib, "twice 1", "Double", "Trouble");
  song(lib, "twice 2", "Double", "Trouble");
  song(lib, "bare", "Plain", "No Cover");
  const bare = path.join(lib, "bare", "Plain - No Cover.txt");
  writeFileSync(bare, `#COVER:cover.jpg\n${readFileSync(bare, "utf8")}`);
  song(lib, "odd", "Odd", "Zero Note");
  const odd = path.join(lib, "odd", "Odd - Zero Note.txt");
  writeFileSync(odd, readFileSync(odd, "utf8").replace(": 20 4 64 la", ": 20 0 64 la\n: 24 0 64 la\n: 28 4 64 la"));
  const data = path.join(work, "data-overview");
  mkdirSync(data);
  writeFileSync(path.join(data, "library.json"), JSON.stringify({ path: lib }));
  const ask = (id: number, title: string, devices: string[], notes: [string, string][] = []) => ({ id, title, artist: "Wish", added_by: "Ben", devices, notes });
  // Flagged before its file was edited: the id is another one now, title and artist still match.
  const flag = {
    id: 3,
    song: { id: "0123456789abcdef01234567", title: "No Cover", artist: "Plain", year: null, duet: false, has_cover: false },
    reports: [
      { device: "a", name: "Anna", reason: "ends_early", note: "the last chorus is missing", at_ms: null, flagged_at: 1797602431 },
      { device: null, name: null, reason: null, note: "", at_ms: 185_000, flagged_at: 1797602477 },
    ],
  };
  writeFileSync(path.join(data, "queue.json"), JSON.stringify({ next_id: 9, requests: [ask(1, "Night Bus", ["a", "b"], [["a", "the live version"]]), ask(2, "Other Song", ["a"])], flags: [flag] }));
  const { app, page } = await launch(data);
  const counts = `[...document.querySelectorAll('.library-tab')].map(t => t.querySelector('.library-count').textContent).join()`;
  const titles = `[...document.querySelectorAll('.library-row .library-row-title')].map(e => e.textContent).join('|')`;
  const side = `document.querySelector('.library-side')?.textContent ?? ''`;
  const text = async (js: string) => String(await page.evaluate(js));
  try {
    await waitFor(page, `${screenName} === 'select' && ${countText} === '5 songs' && ${noSplash}`, 20_000);
    await app.evaluate(({ shell }) => {
      (globalThis as { __shown?: string[] }).__shown = [];
      shell.showItemInFolder = (file: string) => void (globalThis as unknown as { __shown: string[] }).__shown.push(file);
    });
    const shown = () => app.evaluate(() => (globalThis as { __shown?: string[] }).__shown);
    await press(page, "F10");
    await press(page, "ArrowDown", 3);
    await press(page, "Enter");
    const n = await waitFor<string>(page, `(() => { const c = ${counts}; return c && !c.includes('…') ? c : null; })()`, 8000);
    check(n === "2,1,1,2,1,1", "overview: requests, flagged, can't be sung, more than once, missing pictures, small faults", n);
    check((await text(titles)) === "Night Bus|Other Song" && /Ben and 1 other guest/.test(await text(side)) && /the live version/.test(await text(side)), "the most wanted request first, with its note", await text(side));
    await shot(page, "overview-requests");
    // A list longer than the screen scrolls inside; the hints stay on the screen.
    const fits = await page.evaluate(`(() => {
      const list = document.querySelector('.library-rows');
      const extra = Array.from({ length: 60 }, () => list.children[1].cloneNode(true));
      list.append(...extra);
      const box = (q) => document.querySelector(q).getBoundingClientRect();
      const hint = box('.library-overview > .key-hint'), tabs = box('.library-tabs'), back = box('.back-btn'), h1 = box('.library-overview h1');
      const r = { scrolls: list.scrollHeight > list.clientHeight, below: innerHeight - hint.bottom, left: tabs.left, right: innerWidth - tabs.right, apart: back.right < h1.left || back.bottom < h1.top };
      extra.forEach((e) => e.remove());
      return r;
    })()`) as { scrolls: boolean; below: number; left: number; right: number; apart: boolean };
    check(fits.scrolls && fits.below >= 0 && fits.left > 10 && Math.abs(fits.left - fits.right) < 3 && fits.apart, "a long list scrolls inside the screen, which is centred", fits);
    await press(page, "Backspace");
    check(!!(await waitFor(page, `${titles} === 'Other Song'`, 4000)), "Backspace ticks a request off");
    await press(page, "Enter");
    check((await shown())?.length === 0, "a request has no file to show");

    await press(page, "ArrowRight");
    const flagged = await text(side);
    check((await text(titles)) === "No Cover" && /Ends too early: “the last chorus is missing”Anna, /.test(flagged) && /No reason givenOn this computer, .*at 3:05 in the song/.test(flagged), "a flagged song: who says what, and where in the song", flagged);
    await shot(page, "overview-flagged");
    await press(page, "Enter");
    await sleep(400);
    check(JSON.stringify(await shown()) === JSON.stringify([bare]), "Enter shows its file, though it was edited since", await shown());
    await app.evaluate(() => void ((globalThis as { __shown?: string[] }).__shown = []));
    await press(page, "Backspace");
    check(!!(await waitFor(page, `${counts}.startsWith('1,0,')`, 4000)), "Backspace ticks a flagged song off", await text(counts));

    await press(page, "ArrowRight");
    check((await text(titles)) === "No Audio" && /audio file “song.mp3” is not in the song's folder/.test(await text(side)), "a song without its audio, and why", await text(side));
    await shot(page, "overview-broken");
    await press(page, "Enter");
    await sleep(400);
    const file = path.join(lib, "silent", "Broken - No Audio.txt");
    check(JSON.stringify(await shown()) === JSON.stringify([file]), "Enter shows exactly that file", await shown());

    await press(page, "ArrowRight");
    await press(page, "ArrowDown");
    check((await text(titles)) === "Trouble|Trouble" && /identical copy/i.test(await text(side)), "both files of a double song; the second is an identical copy", await text(side));
    await shot(page, "overview-double");
    await press(page, "ArrowRight");
    check((await text(titles)) === "No Cover" && /cover “cover.jpg”/.test(await text(side)), "a missing cover", await text(side));
    await press(page, "ArrowRight");
    check((await text(titles)) === "Zero Note" && /and 1 more like this/.test(await text(side)), "a fault that is there twice is one line", await text(side));
    await shot(page, "overview-faults");

    // The cause is gone: after a rescan the list is empty.
    copyFileSync(audio, path.join(lib, "silent", "song.mp3"));
    await press(page, "Control+r");
    check(!!(await waitFor(page, `${counts} === '1,0,0,2,1,1'`, 15_000)), "after a rescan the repaired song is gone from the list", await text(counts));
    await page.click(".library-tab:nth-child(3)");
    check(/Every song can be sung/.test(await text("document.querySelector('.library-rows').textContent")), "an empty list says so (and a click opens it)");
    await press(page, "Escape");
    check((await text(screenName)) === "settings" && (await text("document.querySelector('.settings-row.focused .settings-label').textContent")) === "Library overview", "Esc: back on its row in the settings");
  } finally {
    await closeApp(app);
  }
}

// --- 6. update note ------------------------------------------------------------------------

/** The visible "Update available" note's text, or null. */
const updateNote = `(() => { const n = document.querySelector('.select-foot .update-note'); return n && !n.hidden && n.getClientRects().length ? n.textContent : null; })()`;

/** A local stand-in for GitHub's releases API: answers with `answer()`, records the requests. */
async function releasesApi(answer: () => { status: number; body: string }): Promise<{ url: string; requests: http.IncomingHttpHeaders[]; close(): Promise<void> }> {
  const requests: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ ...req.headers, ":method": req.method, ":path": req.url });
    const a = answer();
    res.writeHead(a.status, { "Content-Type": "application/json" }).end(a.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/x/y/releases`;
  return { url, requests, close: () => new Promise((r) => server.close(() => r())) };
}

/** Starts the game on library A with `env`; the update note once song select has settled. */
async function noteWith(env: Record<string, string>, data: string, use: (page: Page, app: ElectronApplication) => Promise<void> = async () => {}): Promise<string | null> {
  mkdirSync(data, { recursive: true });
  writeFileSync(path.join(data, "library.json"), JSON.stringify({ path: libA }));
  const { app, page } = await launch(data, env);
  try {
    await waitFor(page, `${screenName} === 'select' && ${countText} === '2 songs'`, 20_000);
    // The check is asked for right after start; an answer, if any, comes within a few seconds.
    const note = (await waitFor<string>(page, updateNote, 4000)) ?? null;
    await use(page, app);
    return note;
  } finally {
    await closeApp(app);
  }
}

async function updateNotes(): Promise<void> {
  const fresh = (name: string) => path.join(work, `data-update-${name}`);
  // A newer release (test hook: no network).
  const note = await noteWith({ ULTRAGECKO_TEST_LATEST_VERSION: "99.0.0" }, fresh("fake"), async (page, app) => {
    await waitFor(page, noSplash, 8000);
    await shot(page, "update-note");
    // Ctrl+U opens the releases page: openExternal stubbed in the main process.
    await app.evaluate(({ shell }) => {
      (globalThis as { __opened?: string[] }).__opened = [];
      shell.openExternal = async (url: string) => void (globalThis as unknown as { __opened: string[] }).__opened.push(url);
    });
    await press(page, "Control+u");
    await sleep(300);
    const opened = await app.evaluate(() => (globalThis as { __opened?: string[] }).__opened);
    check(JSON.stringify(opened) === JSON.stringify(["https://github.com/Maximilian-Walz/ultragecko/releases"]), "Ctrl+U opens the releases page in the browser", opened);
    // Settings → Updates Off hides it, On shows it again.
    await page.evaluate("ugSettings.update({ updates: 'off' })");
    check(!!(await waitFor(page, `${updateNote} === null`, 3000)), "Updates Off: the note is hidden");
    await page.evaluate("ugSettings.update({ updates: 'auto' })");
    check(!!(await waitFor(page, updateNote, 3000)), "Updates on again: the note is back");
  });
  check(note === "Update available: 99.0.0Ctrl U", "a newer release: \"Update available: 99.0.0\" with its key", note);
  check((await noteWith({ ULTRAGECKO_TEST_LATEST_VERSION: "0.0.1" }, fresh("older"))) === null, "an older release: no note");

  // Setting Off from the start: the shell is never asked.
  let asked = 0;
  const api = await releasesApi(() => {
    asked++;
    return { status: 200, body: JSON.stringify([{ tag_name: "v99.1.0", draft: false, prerelease: true }, { tag_name: "v100.0.0", draft: true }]) };
  });
  try {
    const offDir = fresh("off");
    mkdirSync(offDir, { recursive: true });
    writeFileSync(path.join(offDir, "settings.json"), JSON.stringify({ version: 2, updates: "off" }));
    check((await noteWith({ ULTRAGECKO_TEST_UPDATE_API: api.url }, offDir)) === null && asked === 0, "Updates Off: no request, no note", { asked });

    // The real request path against the local API.
    const dir = fresh("api");
    const n1 = await noteWith({ ULTRAGECKO_TEST_UPDATE_API: api.url }, dir);
    check(n1 === "Update available: 99.1.0Ctrl U", "releases API: the newest published release (drafts skipped)", n1);
    const req = api.requests[0] ?? {};
    check(
      api.requests.length === 1 && req[":method"] === "GET" && req["user-agent"] === "ultragecko-update-check" && !req.cookie && !req.authorization,
      "one plain GET with the generic User-Agent, no cookies or credentials",
      req,
    );
    const cache = path.join(dir, "electron", "update-check.json");
    check(existsSync(cache) && JSON.parse(readFileSync(cache, "utf8")).latest === "99.1.0", "the answer is kept in the profile", existsSync(cache) ? readFileSync(cache, "utf8") : "missing");
    const n2 = await noteWith({ ULTRAGECKO_TEST_UPDATE_API: api.url }, dir);
    check(n2 === n1 && (api.requests.length as number) === 2, "the next start asks again", { requests: api.requests.length });
  } finally {
    await api.close();
  }

  // Errors: nothing shown.
  const failing = await releasesApi(() => ({ status: 500, body: "{}" }));
  try {
    check((await noteWith({ ULTRAGECKO_TEST_UPDATE_API: failing.url }, fresh("error"))) === null && failing.requests.length === 1, "an error answer: no note");
  } finally {
    await failing.close();
  }
  // Nobody listens on the closed server's port any more: offline.
  check((await noteWith({ ULTRAGECKO_TEST_UPDATE_API: failing.url }, fresh("offline"))) === null, "offline (connection refused): no note");
}

async function main(): Promise<void> {
  try {
    await firstStart();
    await missingFolder();
    await changeInSettings();
    await scanInProgress();
    await realLibraryOpens();
    await overview();
    await updateNotes();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const failures = failureCount();
  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

void main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
