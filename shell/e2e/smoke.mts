/**
 * End-to-end smoke test of the desktop game against a real song library, driven through
 * the keyboard like a user would (playwright's Electron support).
 *
 *   node e2e/smoke.mts [--library /path/to/Songs] [--shots DIR] [--size 1280x720] [--app PATH]
 *
 * --app runs a packaged build instead of this checkout's shell (e.g.
 * shell/release/ultragecko-<version>-x86_64.AppImage; see lib.mts gameLaunch).
 *
 * Needs the built server (cargo build -p ultragecko-server), the built UI
 * (pnpm --dir web/app build) and the compiled shell (pnpm --dir shell build).
 * The window is shown without focus (hidden windows distort timing). Settings are written
 * to a temporary data dir, not the user's.
 *
 * Library: --library DIR (only read), default the generated demo library
 * (scripts/gen-demo-library.py, generated if missing). Song choices are searched by name;
 * the defaults exist in the demo library and can be overridden: --song (a song with video),
 * --duet-song, --search (a word that matches a few songs), --legacy-folder.
 *
 * Legacy video fallback: the test builds a fixture library in a temp dir from
 * --legacy-folder: symlinks to the folder's files plus a copy of its .txt whose #VIDEO names
 * an AVI/MPG file (the folder's own, or a few seconds of MPEG-4 in an AVI made with ffmpeg
 * when it has none). The real library is only read. The fixture also holds an unplayable
 * copy (its #MP3 names a file that does not exist) and a copy whose audio is MPEG Layer II
 * (3 s generated with ffmpeg into an .mp3 file), since a library may have neither (the scan
 * must flag Layer II as needing conversion).
 *
 * Resources: the page counts live capture tracks, AudioContexts and pitch-detector
 * worklets; repeated mic setup visits and songs must not leave any behind.
 *
 * Origin filter (merged libraries, `#ULTRAGECKO-ORIGIN`): if the library has origins, the
 * test cycles them with Ctrl+O and checks the chip, counts, random picks, the detail line
 * and Esc (search first, then the filter); without origins it checks that none of it shows.
 *
 * Namesakes (songs sharing artist and title): only their tiles carry the variant label.
 */
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { holdKey } from "./hold-scroll.mts";
import { check, closeApp, failureCount, gameLaunch, gameWindow, library as chooseLibrary, opt, ROOT, sleep, waitFor, waitOrFail } from "./lib.mts";

const { dir: library, demo } = chooseLibrary();
const shots = path.resolve(opt("shots", path.join(ROOT, "testdata/generated/e2e-shots"))!);
const size = opt("size", "1280x720")!;
// Defaults: songs of the demo library; with another library, the developer's former picks.
const SONG = opt("song", demo ? "glass house party" : "dancing queen")!;
const LEGACY_FOLDER = opt("legacy-folder", demo ? "The Velvet Axolotls - Basking Lamp" : "Ace of Base - All That She Wants")!;
const UNDECODABLE = opt("undecodable-song", "layertwotest")!;
const DUET = opt("duet-song", demo ? "duet for two teacups" : "hakuna matata")!;
const SEARCH = opt("search", demo ? "night" : "abba")!;
mkdirSync(shots, { recursive: true });

async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(shots, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(`      screenshot ${file}`);
}

// The screen's own class (screens may carry state classes too, e.g. "select has-queue").
const screenName = `[...(document.querySelector('#app > .screen')?.classList ?? [])].find((c) => c !== 'screen' && c !== 'entering')`;
const countText = `document.querySelector('.song-count')?.textContent`;

async function search(page: Page, text: string): Promise<void> {
  await page.keyboard.press("Escape"); // clear
  await sleep(200);
  await page.keyboard.type(text, { delay: 30 });
  await sleep(700);
}

/** Interface sounds that start while `fn` runs (theme/sfx.ts log); null: audio is not running yet. */
async function soundsOf(page: Page, fn: () => Promise<void>): Promise<string[] | null> {
  const n = (await page.evaluate("window.ugSfx.playedCount")) as number;
  await fn();
  const { all, count } = (await page.evaluate("({ all: window.ugSfx.played.slice(), count: window.ugSfx.playedCount })")) as { all: string[]; count: number };
  if (n === 0 && count === 0) return null;
  return count === n ? [] : all.slice(-(count - n));
}

/** Checks a "can't do that" refusal: exactly one "deny" (skipped while audio is not running). */
function checkDenied(sounds: string[] | null, what: string, extra: Record<string, unknown> = {}): void {
  if (sounds === null) console.log(`      audio not running: ${what} not checked`);
  else check(JSON.stringify(sounds) === '["deny"]', `${what}: refused (deny sound only)`, { sounds, ...extra });
}

/** Builds the legacy-video fixture library; returns its root and the song's search text. */
function legacyFixture(root: string): string {
  const src = path.join(path.resolve(library!), LEGACY_FOLDER);
  const files = readdirSync(src);
  const txt = files.find((f) => /\.txt$/i.test(f));
  if (!txt) throw new Error(`${src}: needs a .txt`);
  const dir = path.join(root, `${LEGACY_FOLDER} (legacy video)`);
  mkdirSync(dir, { recursive: true });
  for (const f of files) if (f !== txt) symlinkSync(path.join(src, f), path.join(dir, f));
  // The folder's own legacy video, else a few seconds of MPEG-4 Part 2 in an AVI (not playable in Chromium).
  let legacy = files.find((f) => /\.(avi|mpe?g|flv|wmv)$/i.test(f));
  if (!legacy) {
    legacy = "legacy.avi";
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=4",
      "-c:v", "mpeg4", "-f", "avi", path.join(dir, legacy)]);
  }
  const text = readFileSync(path.join(src, txt), "latin1")
    .replace(/^#VIDEO:.*$/im, `#VIDEO:${legacy}`)
    .replace(/^#TITLE:(.*?)\r?$/im, "#TITLE:$1 legacyvideotest");
  writeFileSync(path.join(dir, txt), text, "latin1");
  const broken = path.join(root, `${LEGACY_FOLDER} (unplayable)`);
  mkdirSync(broken);
  writeFileSync(
    path.join(broken, txt),
    readFileSync(path.join(src, txt), "latin1")
      .replace(/^#(MP3|AUDIO):.*$/gim, "#MP3:missing-audio.mp3")
      .replace(/^#TITLE:(.*?)\r?$/im, "#TITLE:$1 unplayabletest"),
    "latin1",
  );
  // MPEG Layer II audio in an .mp3 (Chromium cannot decode it).
  const layer2 = path.join(root, `${LEGACY_FOLDER} (layer II)`);
  mkdirSync(layer2);
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=3", "-ac", "2", "-ar", "44100",
    "-c:a", "mp2", "-b:a", "128k", "-f", "mp2", path.join(layer2, "layer2.mp3")]);
  writeFileSync(
    path.join(layer2, txt),
    readFileSync(path.join(src, txt), "latin1")
      .replace(/^#(MP3|AUDIO):.*$/gim, "#MP3:layer2.mp3")
      .replace(/^#(VIDEO|COVER|BACKGROUND):.*\r?\n/gim, "")
      .replace(/^#TITLE:(.*?)\r?$/im, "#TITLE:$1 layertwotest"),
    "latin1",
  );
  console.log(`      legacy fixture: ${dir} (#VIDEO:${legacy}), Layer II copy: ${layer2}`);
  return "legacyvideotest";
}

/**
 * Songs sharing artist and title (the demo library has a solo and a duet "Slow Blink"): their
 * tiles carry a quiet variant label after the artist, every other tile none (a long label may
 * end in an ellipsis; the details panel lists edition, length and origins). Leaves the search
 * cleared.
 */
async function namesakes(page: Page): Promise<void> {
  type S = { id: string; title: string; duet: boolean; variant: string | null };
  const all = (await page.evaluate("fetch('/api/v1/songs?limit=500').then(r => r.json()).then(j => j.items)")) as S[];
  const named = all.filter((s) => s.variant);
  if (demo) {
    check(
      named.length === 2 && named.every((s) => s.title === "Slow Blink") && named.some((s) => s.duet && s.variant === "Duet · From Felix") &&
        named.some((s) => !s.duet && /^\d+:\d\d · From Rosa$/.test(s.variant!)),
      "demo library: only the two \"Slow Blink\" charts have a variant label",
      named.map((s) => `${s.title}${s.duet ? " (duet)" : ""}: ${s.variant}`),
    );
  }
  // Every tile on the first screen: a label exactly where the song has one.
  const tiles = `[...document.querySelectorAll('.tile[data-id]:not([data-id=""])')].map(t => ({ id: t.dataset.id, label: t.querySelector('.tile-variant')?.textContent ?? null,
    artistClip: (() => { const a = t.querySelector('.tile-artist-name'); return a ? a.scrollWidth - a.clientWidth : 0; })(),
    labelClip: (() => { const l = t.querySelector('.tile-variant'); return l ? l.scrollWidth - l.clientWidth : 0; })() }))`;
  const byId = new Map(all.map((s) => [s.id, s]));
  const want = (s: S) => (s.variant ?? "").split(" · ").filter((p) => p && !(s.duet && p === "Duet")).join(" · ") || null;
  const mismatches = (list: { id: string; label: string | null }[]) => list.filter((t) => { const s = byId.get(t.id); return !s || want(s) !== t.label; });
  const first = (await page.evaluate(tiles)) as { id: string; label: string | null }[];
  check(first.length > 0 && mismatches(first).length === 0, "tiles without a namesake have no label", mismatches(first));
  if (named.length === 0) return;
  await search(page, named[0].title.toLowerCase());
  await sleep(800); // covers
  const found = (await page.evaluate(tiles)) as { id: string; label: string | null; labelClip: number }[];
  check(found.filter((t) => t.label).length >= 2 && mismatches(found).length === 0, "namesakes' tiles show their variant label (a duet's badge is not repeated)", found);
  // A label keeps its room against the artist up to 70 % of the tile; a longer one (an edition
  // plus origins) ends in an ellipsis, and the details panel shows those facts in full. The
  // demo's short labels must fit whole.
  const cut = found.filter((t) => t.labelClip > 0);
  if (demo) check(cut.length === 0, "the demo's variant labels fit their tiles whole", cut);
  else if (cut.length) console.log(`      variant labels cut short on narrow tiles (full in the details panel): ${cut.length}`);
  await shot(page, "02e-namesakes");
  await page.keyboard.press("Escape");
  await sleep(600);
}

/** Ctrl+O origin filter (see the header). Leaves the filter off. */
async function originFilter(page: Page, fullCount: string): Promise<void> {
  type Origin = { value: string; count: number };
  const origins = (await page.evaluate("fetch('/api/v1/origins').then(r => r.json()).then(j => j.items)")) as Origin[];
  const sel = "window.ugApp.select";
  const chip = `(() => { const b = document.querySelector('.tool.origin'); const r = b?.getBoundingClientRect();
    return { shown: !!r && r.width > 0, text: b?.textContent ?? '', count: document.querySelector('.origin-count')?.textContent ?? '',
      active: !!b?.classList.contains('active'), songCount: ${countText}, origin: ${sel}.origin,
      hint: document.querySelector('.select-hints')?.textContent ?? '',
      overflow: (() => { const bar = document.querySelector('.select-bar'); return bar.scrollWidth - bar.clientWidth; })(),
      clipped: (() => { const l = document.querySelector('.origin-label'); return l ? l.scrollWidth - l.clientWidth : 0; })() }; })()`;
  type Chip = { shown: boolean; text: string; count: string; active: boolean; songCount: string; origin: string | null; hint: string; overflow: number; clipped: number };
  if (origins.length === 0) {
    await page.keyboard.press("Control+o");
    await sleep(300);
    const c = (await page.evaluate(chip)) as Chip;
    check(!c.shown && c.origin === null && !/Ctrl O/.test(c.hint), "library without origins: no origin filter UI, Ctrl+O does nothing", c);
    return;
  }
  console.log(`      origins: ${origins.map((o) => `${o.value} (${o.count})`).join(", ")}`);
  const idle = (await page.evaluate(chip)) as Chip;
  check(idle.shown && /From: Everyone/.test(idle.text) && !idle.active && /Ctrl O/.test(idle.hint), "origin filter shows in the toolbar (From: Everyone, Ctrl O hint)", idle);
  check(idle.overflow <= 0 && idle.clipped <= 0, "the toolbar still fits with the filter", idle);

  // The detail panel names the focused song's origins.
  await page.keyboard.press("Home");
  await sleep(500);
  const detail = (await page.evaluate(`({ origins: ${sel}.focused()?.origins, meta: document.querySelector('.detail-meta')?.textContent ?? '' })`)) as { origins: string[]; meta: string };
  check(detail.origins.length > 0 && detail.origins.every((o) => detail.meta.includes(o)) && /From /.test(detail.meta), "the detail panel names the song's origins", detail);

  // Ctrl+O: the first origin.
  const first = origins[0];
  await page.keyboard.press("Control+o");
  const on = await waitFor<Chip>(page, `(() => { const c = ${chip}; return c.origin === ${JSON.stringify(first.value)} && ${sel}.list.loaded && /\\d/.test(c.count) ? c : null; })()`, 10_000);
  check(!!on && on.active && on.text.includes(`From: ${first.value}`) && on.count === `${first.count} ${first.count === 1 ? "song" : "songs"}` && on.songCount === "",
    "Ctrl+O filters by the first origin; the chip shows it with the song count", { on, first });
  check(!!on && /Esc All songs/.test(on.hint) && on.overflow <= 0 && on.clipped <= 0, "filter hint shows Esc, the toolbar fits", on);
  await sleep(1200); // covers
  await shot(page, "02c-origin-filter");
  const firstRow = (await page.evaluate(`[0,1,2,3,4].filter(i => i < ${sel}.list.total).map(i => ${sel}.list.get(i)?.origins ?? [])`)) as string[][];
  check(firstRow.length > 0 && firstRow.every((o) => o.includes(first.value)), "the list only holds songs of that origin", firstRow);
  // Every origin's chip fits too (names and counts differ).
  for (const o of origins.slice(1)) {
    await page.keyboard.press("Control+o");
    const c = await waitFor<Chip>(page, `(() => { const c = ${chip}; return c.origin === ${JSON.stringify(o.value)} && ${sel}.list.loaded ? c : null; })()`, 10_000);
    const want = `${o.count} ${o.count === 1 ? "song" : "songs"}`;
    check(!!c && c.count === want && c.overflow <= 0 && c.clipped <= 0, `the chip for ${o.value} shows its count and fits the toolbar`, { c, want });
  }
  // Back to the first origin (Ctrl+O wraps through Everyone).
  await page.keyboard.press("Control+o");
  await page.keyboard.press("Control+o");
  await waitOrFail(page, `${sel}.origin === ${JSON.stringify(first.value)} && ${sel}.list.loaded`, "the first origin's list", 10_000);
  await sleep(800);

  // Random respects the filter.
  const picks: string[][] = [];
  for (let k = 0; k < 3; k++) {
    await page.keyboard.press("Control+r");
    await sleep(1100);
    picks.push((await page.evaluate(`${sel}.focused()?.origins ?? []`)) as string[]);
  }
  check(picks.every((o) => o.includes(first.value)), "random picks respect the origin filter", picks);

  // A search inside the filter; Esc clears the search only, the next Esc the filter.
  await page.keyboard.type("a", { delay: 30 });
  await sleep(700);
  const both = (await page.evaluate(chip)) as Chip;
  const n = parseInt(both.count, 10);
  check(both.origin === first.value && n > 0 && n <= first.count && /Esc Clear search/.test(both.hint), "search works inside the origin filter", both);
  await shot(page, "02d-origin-filter-search");
  await page.keyboard.press("Escape");
  await sleep(500);
  const afterEsc = (await page.evaluate(`({ q: ${sel}.query, c: ${chip} })`)) as { q: string; c: Chip };
  check(afterEsc.q === "" && afterEsc.c.origin === first.value, "Esc clears the search first and keeps the origin filter", afterEsc);
  await page.keyboard.press("Escape");
  const off = await waitFor<Chip>(page, `(() => { const c = ${chip}; return c.origin === null && c.songCount === ${JSON.stringify(fullCount)} ? c : null; })()`, 10_000);
  check(!!off && !off.active && /From: Everyone/.test(off.text), "the next Esc shows all songs again", off);

  // Ctrl+O cycles every origin, then back to everyone.
  const seen: (string | null)[] = [];
  for (let k = 0; k <= origins.length; k++) {
    await page.keyboard.press("Control+o");
    await sleep(150);
    seen.push((await page.evaluate(`${sel}.origin`)) as string | null);
  }
  check(JSON.stringify(seen) === JSON.stringify([...origins.map((o) => o.value), null]), "Ctrl+O cycles Everyone → each origin → Everyone", seen);
  await waitOrFail(page, `${countText} === ${JSON.stringify(fullCount)}`, "the full song count", 10_000);
}

/** Home/End, PageUp/PageDown and Esc to the toolbar and back from deep in the list. */
async function bigLibraryKeys(page: Page): Promise<void> {
  const sel = "window.ugApp.select";
  const st = `({ i: ${sel}.focusIndex, zone: ${sel}.zone, total: ${sel}.list.total, cols: ${sel}.cols,
    focusedTool: document.querySelector('.select-bar .tool.focused')?.textContent ?? null, hint: document.querySelector('.select-hints')?.textContent ?? '',
    inView: (() => { const t = document.querySelector('.tile.focused'); const sc = document.querySelector('.grid-scroller').getBoundingClientRect(); const r = t?.getBoundingClientRect();
      return !!r && r.top >= sc.top - 1 && r.bottom <= sc.bottom + 1; })() })`;
  type St = { i: number; zone: string; total: number; cols: number; focusedTool: string | null; hint: string; inView: boolean };
  await page.keyboard.press("Home");
  await sleep(400);
  const home = (await page.evaluate(st)) as St;
  check(home.i === 0 && /Home End First \/ last/.test(home.hint) && /Esc Menu/.test(home.hint), "Home: first song; the hint names Home/End and Esc Menu", home);
  await page.keyboard.press("PageDown");
  await sleep(500);
  const pd = (await page.evaluate(st)) as St;
  check(pd.i > home.i + pd.cols && pd.i % pd.cols === 0 && pd.inView, "PageDown moves a screenful of rows", pd);
  await page.keyboard.press("PageUp");
  await sleep(500);
  check(((await page.evaluate(st)) as St).i === 0, "PageUp moves back");
  await page.keyboard.press("End");
  await sleep(900);
  const end = (await page.evaluate(st)) as St;
  check(end.i === end.total - 1 && end.inView, "End: last song, scrolled into view", end);
  await page.keyboard.press("Escape");
  await sleep(300);
  const tb = (await page.evaluate(st)) as St;
  check(tb.zone === "toolbar" && !!tb.focusedTool && tb.i === end.i && /Back to the songs/.test(tb.hint), "Esc with nothing to clear focuses the toolbar from the end of the list", tb);
  await shot(page, "02e-esc-toolbar");
  await page.keyboard.press("Escape");
  await sleep(300);
  const back = (await page.evaluate(st)) as St;
  check(back.zone === "grid" && back.i === end.i && back.inView, "Esc again returns to the same song", back);
  // Interface sounds (theme/ui-sounds.ts): a click sounds like the same key would.
  const since = (n: number) => `(() => { const s = window.ugSfx; return s.playedCount === ${n} ? [] : s.played.slice(-(s.playedCount - ${n})); })()`;
  const n0 = (await page.evaluate("window.ugSfx.playedCount")) as number;
  if (n0 > 0) {
    await page.click(".select-bar .tool.search");
    await sleep(150);
    const clicked = (await page.evaluate(since(n0))) as string[];
    const n1 = (await page.evaluate("window.ugSfx.playedCount")) as number;
    await page.keyboard.press("Escape");
    await sleep(300);
    const esc = (await page.evaluate(since(n1))) as string[];
    check(JSON.stringify(clicked) === '["move"]' && JSON.stringify(esc) === '["back"]', "sounds: clicking the search box ticks, Esc pings back", { clicked, esc });
    check(((await page.evaluate(st)) as St).zone === "grid", "Esc returns from the search box to the songs");
  } else console.log("      no interface sound played yet (audio not running?): click sounds not checked");
  // Typing from the toolbar searches and returns to the list.
  await page.keyboard.press("Escape");
  await page.keyboard.type("ab", { delay: 30 });
  await sleep(300);
  const typed = (await page.evaluate(`({ q: ${sel}.query, zone: ${sel}.zone })`)) as { q: string; zone: string };
  check(typed.q === "ab" && typed.zone === "grid", "typing in the toolbar searches and goes back to the list", typed);
  await page.keyboard.press("Escape");
  await sleep(700);
}

/** Settings → Preview results / Preview sounds: every end title, 1–4 players, nothing saved. */
async function previews(page: Page): Promise<void> {
  // The preview uses the focused song: the first one of the whole list, which has audio.
  if (await page.evaluate("window.ugApp.select.query")) await page.keyboard.press("Escape");
  await sleep(700);
  await page.keyboard.press("Home");
  await sleep(600);
  const before = (await page.evaluate(`(() => { const f = window.ugApp.select.focused(); const p = new URLSearchParams({ song_id: f.id, artist: f.artist, title: f.title, limit: '100' });
    return fetch('/api/v1/highscores?' + p).then(r => r.json()).then(j => j.items.length); })()`)) as number;
  await page.keyboard.press("F10");
  await sleep(400);
  const idx = (await page.evaluate("[...document.querySelectorAll('.settings-row .settings-label')].findIndex(e => e.textContent === 'Preview results')")) as number;
  for (let k = 0; k < idx; k++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const open = await waitFor(page, `${screenName} === 'results-preview' && !!document.querySelector('.results.revealed')`, 8000);
  check(!!open, "Settings → Preview results opens the results screen");
  const info = `({ title: document.querySelector('.preview-title')?.firstChild?.textContent, cards: document.querySelectorAll('.result-card').length,
    signs: [...document.querySelectorAll('.result-title')].map(e => e.textContent), board: document.querySelectorAll('.board-row.mine').length + document.querySelectorAll('.board-chip').length })`;
  type Info = { title: string; cards: number; signs: string[]; board: number };
  for (let k = 0; k < 10; k++) await page.keyboard.press("ArrowLeft");
  await sleep(300);
  const low = (await page.evaluate(info)) as Info;
  check(low.title === "Hibernating" && low.signs[0] === "Hibernating" && low.board === low.cards, "← to the start: Hibernating (the entry is on the board or listed below it)", low);
  const seen: string[] = [low.signs[0]];
  for (let k = 0; k < 8; k++) {
    await page.keyboard.press("ArrowRight");
    await sleep(120);
    seen.push(((await page.evaluate(info)) as Info).signs[0]);
  }
  const want = ["Hibernating", "Terrarium decor", "Hatchling", "Tail dropper", "Night crawler", "Wall climber", "Ceiling walker", "Neon legend", "Ultragecko"];
  check(JSON.stringify(seen) === JSON.stringify(want), "→ steps through every end title", seen);
  for (let k = 0; k < 3; k++) await page.keyboard.press("ArrowUp");
  await sleep(3000);
  const four = (await page.evaluate(info)) as Info;
  check(four.cards === 4 && new Set(four.signs).size === 4, "↑ adds players up to 4, each with a different title", four);
  await shot(page, "12-preview-results-4p");
  // The song again, quietly, after the race (a third of the song's evened-out volume, from its highlight).
  const music = await waitFor<{ vol: number; target: number; t: number; paused: boolean; start: number }>(
    page,
    `(() => { const m = window.ugApp.current.results?.music; const a = m?.audio; const f = window.ugApp.select.focused();
      const start = (f.preview_start_ms ?? f.notes_end_ms * 0.4) / 1000;
      return a && !a.paused && a.volume >= m.volume * 0.95 ? { vol: a.volume, target: m.volume, t: a.currentTime, paused: a.paused, start } : null; })()`,
    10_000,
  );
  check(!!music && music.vol <= music.target + 0.01 && music.target <= 1 && music.t >= music.start - 1, "results: the song plays again quietly from its highlight", music);
  // Ctrl+M mutes it (the song select preview's mute, same setting), and back.
  await page.evaluate("window.__m1 = window.ugApp.current.results?.music?.audio");
  await page.keyboard.press("Control+m");
  await sleep(1300);
  const muted = (await page.evaluate(`({ muted: window.ugSettings.value.previewMuted, paused: !window.__m1 || window.__m1.paused,
    hint: document.querySelector('.results-music-key')?.textContent })`)) as { muted: boolean; paused: boolean; hint: string };
  check(muted.muted && muted.paused && /Music on/.test(muted.hint), "Ctrl+M on the results mutes the song (same setting as the preview)", muted);
  await page.keyboard.press("Control+m");
  const again = await waitFor<number>(page, "(() => { const a = window.ugApp.current.results?.music?.audio; return a && !a.paused && a.volume > 0.05 ? a.volume : null; })()", 6000);
  check(!!again && !(await page.evaluate("window.ugSettings.value.previewMuted")), "Ctrl+M again plays it again", again);
  await page.evaluate("window.__resultsAudio = window.ugApp.current.results?.music?.audio");
  await page.keyboard.press("Escape");
  await sleep(400);
  const back = (await page.evaluate(`({ screen: ${screenName}, row: document.querySelector('.settings-row.focused .settings-label')?.textContent })`)) as { screen: string; row: string };
  check(back.screen === "settings" && back.row === "Preview results", "Esc returns to Settings on the same row", back);
  await sleep(1200);
  check((await page.evaluate("!window.__resultsAudio || window.__resultsAudio.paused")) === true, "leaving the results fades the song out");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await sleep(400);
  const sounds = (await page.evaluate(`({ open: !!document.querySelector('#app > .screen.sounds'), rows: document.querySelectorAll('.sound-row').length })`)) as { open: boolean; rows: number };
  check(sounds.open && sounds.rows >= 16, "Preview sounds lists every interface sound", sounds);
  await page.keyboard.press("Enter");
  await shot(page, "12b-preview-sounds");
  await page.keyboard.press("Escape");
  await sleep(300);
  await page.keyboard.press("Escape");
  await sleep(500);
  const after = (await page.evaluate(`(() => { const f = window.ugApp.select.focused(); const p = new URLSearchParams({ song_id: f.id, artist: f.artist, title: f.title, limit: '100' });
    return fetch('/api/v1/highscores?' + p).then(r => r.json()).then(j => j.items.length); })()`)) as number;
  check(after === before && (await page.evaluate(screenName)) === "select", "the previews wrote no highscores", { before, after });
}

/**
 * Counts what the page holds open: live capture tracks (getUserMedia), AudioContexts not
 * closed, and pitch-detector worklets still running (ugPitch). Installed before the page's
 * scripts run.
 */
const LEAK_PROBE = `(() => {
  const w = window; const tracks = []; const ctxs = [];
  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) { const gum = md.getUserMedia.bind(md); md.getUserMedia = async (c) => { const s = await gum(c); tracks.push(...s.getTracks()); return s; }; }
  const AC = w.AudioContext;
  w.AudioContext = class extends AC { constructor(...a) { super(...a); ctxs.push(this); } };
  w.__leaks = () => ({ tracks: tracks.filter((t) => t.readyState === 'live').length, contexts: ctxs.filter((c) => c.state !== 'closed').length,
    pitchNodes: w.ugPitch ? w.ugPitch.liveNodes() : -1 });
})()`;
type Leaks = { tracks: number; contexts: number; pitchNodes: number };

/**
 * Repeated mic setup visits and songs leave nothing open: the mic setup opens every input
 * (to show its level) and closes the ones no player uses when left; pitch worklets of closed
 * inputs end; songs create no AudioContexts and keep no captures.
 */
async function leakChecks(page: Page): Promise<void> {
  // The probe is an init script added once the app runs; a page that loaded before that (a
  // packaged build starts fast) gets it now. It counts captures and contexts made from here on,
  // which is all the checks below compare.
  if (!(await page.evaluate("typeof window.__leaks === 'function'"))) await page.evaluate(LEAK_PROBE);
  const leaks = () => page.evaluate("window.__leaks()") as Promise<Leaks>;
  const same = (a: Leaks, b: Leaks) => a.tracks === b.tracks && a.contexts === b.contexts && a.pitchNodes === b.pitchNodes;
  let key: string | null = null;
  const visit = async (): Promise<Leaks> => {
    await page.evaluate("window.ugApp.micSetup(() => window.ugApp.show(window.ugApp.select))");
    const during = await waitOrFail<Leaks>(page, `${screenName} === 'mics' && (() => { const l = window.__leaks(); return l.tracks > 3 ? l : null; })()`, "the mic setup opening every input", 15_000);
    key ??= (await page.evaluate("window.ugMics().list().find((m) => m.kind === 'local' && !m.monitor && m.connected)?.key ?? null")) as string | null;
    await page.keyboard.press("Escape");
    await waitOrFail(page, `${screenName} === 'select'`, "song select after the mic setup", 5000);
    return during;
  };
  // One player, on the first input.
  await visit();
  if (!check(!!key, "an input to assign", key)) return;
  await page.evaluate(`(() => { window.ugSettings.update({ players: 1 }); [0, 1, 2, 3].forEach((i) => window.ugSettings.updateSlot(i, { mic: i === 0 ? ${JSON.stringify(key)} : null })); })()`);
  const during = await visit();
  // Settled: only the assigned input is open, with its worklets.
  const base = await waitOrFail<Leaks>(page, "(() => { const l = window.__leaks(); return l.tracks === 1 && l.pitchNodes >= 1 && l.pitchNodes <= 2 ? l : null; })()",
    "only the assigned input open after leaving the mic setup", 10_000).catch((e: Error) => (check(false, e.message), null));
  if (!base) {
    console.log(`      leaks now: ${JSON.stringify(await leaks())}, in the mic setup: ${JSON.stringify(during)}`);
    return;
  }
  check(during.tracks > base.tracks && during.pitchNodes > base.pitchNodes, "the mic setup opens every input (and its pitch worklets)", { during, base });
  for (let k = 0; k < 3; k++) await visit();
  const afterVisits = await waitFor<Leaks>(page, `(() => { const l = window.__leaks(); return l.tracks === ${base.tracks} && l.pitchNodes === ${base.pitchNodes} ? l : null; })()`, 10_000);
  check(!!afterVisits && same(afterVisits, base), "3 more mic setup visits: the same tracks, AudioContexts and pitch worklets as before", { base, after: afterVisits ?? (await leaks()) });
  // Two songs (quit after a few seconds of singing).
  for (let k = 0; k < 2; k++) {
    await search(page, SONG);
    await page.keyboard.press("Enter");
    await waitOrFail(page, "window.ugApp.current?.state === 'playing'", `"${SONG}" playing`, 30_000);
    await sleep(3000);
    await page.keyboard.press("Escape");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await waitOrFail(page, `${screenName} === 'select'`, "song select after quitting", 5000);
  }
  await sleep(1000);
  const afterSongs = await leaks();
  check(same(afterSongs, base), "2 songs: the same tracks, AudioContexts and pitch worklets as before", { base, after: afterSongs });
  await page.keyboard.press("Escape");
}

/** 14 inputs as a PipeWire desktop lists them: most stereo, five monitors, a "Default" alias. */
const DEVICES = [
  ["default", "Default"],
  ["d1", "Built-in Audio Analog Stereo"],
  ["d2", "Monitor of Built-in Audio Analog Stereo"],
  ["d3", "HD Pro Webcam C920 Analog Stereo"],
  ["d4", "USB Audio CODEC Analog Stereo"],
  ["d5", "Monitor of USB Audio CODEC Analog Stereo"],
  ["d6", "Scarlett 2i2 USB Analog Stereo"],
  ["d7", "Monitor of Scarlett 2i2 USB Analog Stereo"],
  ["d8", "Blue Yeti Analog Stereo"],
  ["d9", "Monitor of GA102 High Definition Audio Controller Digital Stereo (HDMI)"],
  ["d10", "Logitech PRO X Wireless Gaming Headset Mono"],
  ["d11", "Monitor of Logitech PRO X Wireless Gaming Headset Analog Stereo"],
  ["d12", "Line In (Built-in Audio)"],
  ["d13", "Rode NT-USB Mini Analog Stereo"],
];
const MOCK_DEVICES = `(() => {
  const md = navigator.mediaDevices;
  const devs = ${JSON.stringify(DEVICES)};
  md.enumerateDevices = async () => devs.map(([id, label]) => ({ deviceId: id, groupId: id, kind: 'audioinput', label, toJSON() { return this; } }));
  const gum = md.getUserMedia.bind(md);
  md.getUserMedia = (c) => { if (c && typeof c.audio === 'object') { const a = { ...c.audio }; delete a.deviceId; c = { ...c, audio: a }; } return gum(c); };
})()`;

/**
 * The focused row of the mic list (or, with `end`, the list scrolled to its end) is
 * completely visible: its border box lies inside the list box minus the edge fades (with a
 * small margin), and nothing else covers its corners. Measured after the screen settled
 * (meters and notes fill in on the first frames and change the layout).
 */
const MIC_ROW_VISIBLE = `(() => { const list = document.querySelector('.mics-list'); const f = list?.querySelector('.focused'); if (!f) return { ok: false, why: 'no focus' };
  const row = f.closest('.mic-row, .mic-showall, .mic-action') ?? f; const lr = list.getBoundingClientRect(); const rr = row.getBoundingClientRect();
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize); const margin = 3;
  const fadeT = list.classList.contains('fade-top') ? 1.4 * rem : 0; const fadeB = list.classList.contains('fade-bottom') ? 1.4 * rem : 0;
  const inside = rr.top >= lr.top + fadeT + margin && rr.bottom <= lr.bottom - fadeB - margin;
  const covered = [[rr.left + 4, rr.top + 2], [rr.right - 4, rr.top + 2], [rr.left + 4, rr.bottom - 2], [rr.right - 4, rr.bottom - 2]]
    .some(([x, y]) => { const e = document.elementFromPoint(x, y); return !e || !list.contains(e); });
  const last = row === list.lastElementChild; const toEnd = list.scrollHeight - list.clientHeight - list.scrollTop;
  return { ok: inside && !covered && (!last || (toEnd <= 1 && !fadeB)), last, kind: row.className, toEnd: Math.round(toEnd), covered,
    row: [Math.round(rr.top), Math.round(rr.bottom * 10) / 10], list: [Math.round(lr.top), Math.round(lr.bottom * 10) / 10], fade: [fadeT, fadeB] }; })()`;
type RowVisible = { ok: boolean; last: boolean; kind: string };

/** Mic setup with a long device list (enumerateDevices mocked, all on the fake stereo device). */
async function longDeviceList(appHandle: ElectronApplication, page: Page): Promise<void> {
  await appHandle.context().addInitScript(MOCK_DEVICES);
  await page.evaluate("location.reload()").catch(() => {});
  await sleep(1000);
  await waitOrFail(page, `(${countText} || '').match(/songs?$/)`, "the song list after a reload", 30_000);
  // No warning on any card ("shared", "not connected"): an unwarned card's mic line is
  // empty until the first meter frame, the case that once cut off the list's last row.
  await page.evaluate("[0, 1, 2, 3].forEach((i) => window.ugSettings.updateSlot(i, { mic: null }))");
  await page.evaluate("window.ugApp.micSetup(() => window.ugApp.show(window.ugApp.select))");
  await waitOrFail(page, `${screenName} === 'mics' && document.querySelectorAll('.mic-row').length > 3`, "the mic setup with the mocked devices", 10_000);
  await sleep(2500);
  const look = `(() => { const list = document.querySelector('.mics-list'); const lr = list.getBoundingClientRect();
    const rows = [...document.querySelectorAll('.mics-list .mic-row')].map(r => r.dataset.device);
    const help = document.querySelector('.mics-help-card').getBoundingClientRect(); const hint = document.querySelector('.mics > .key-hint').getBoundingClientRect();
    const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const f = document.querySelector('.mics-list .focused')?.getBoundingClientRect();
    return { rows, showAll: document.querySelector('.mic-showall')?.textContent ?? null, channels: document.querySelectorAll('.mics-list .mic-value .mic-field-label').length,
      scrollable: list.scrollHeight > list.clientHeight, scrollbar: (() => { const t = document.querySelector('.mics-list-wrap .glass-thumb'); const r = t?.getBoundingClientRect(); return t && !t.closest('.off') ? Math.round(r.height) : 0; })(),
      overlap: overlap(lr, help) || overlap(lr, hint), focusIn: f ? f.top >= lr.top - 1 && f.bottom <= lr.bottom + 1 : null }; })()`;
  type Look = { rows: string[]; showAll: string | null; channels: number; scrollable: boolean; scrollbar: number; overlap: boolean; focusIn: boolean | null };
  const l0 = (await page.evaluate(look)) as Look;
  // Hidden: the "Monitor of …" loopbacks and the "Default" alias.
  const hidden = DEVICES.filter(([, n]) => /^(Monitor of|Default$)/.test(n)).map(([, n]) => n);
  const mics = DEVICES.map(([, n]) => n).filter((n) => !hidden.includes(n));
  check(l0.rows.length === new Set(l0.rows).size && mics.every((n) => l0.rows.includes(n)) && !l0.rows.some((r) => hidden.includes(r)),
    "long device list: one row per device, monitors and aliases collapsed", l0);
  check(!!l0.showAll && /Show all inputs/.test(l0.showAll) && l0.showAll.includes(`${hidden.length} more`), "a Show all inputs row names how many are hidden", l0.showAll);
  check(l0.scrollable && l0.scrollbar > 0 && !l0.overlap, "the list scrolls with a visible (glass) scrollbar; nothing overlaps it", l0);
  for (let k = 0; k < 60; k++) await page.keyboard.press("ArrowDown");
  await sleep(500);
  const l1 = (await page.evaluate(look)) as Look;
  check(l1.focusIn === true && (await page.evaluate("JSON.parse(window.ugApp.current.focusKey).kind")) === "showAll", "↓ to the end: Show all inputs, in view", l1);
  const v1 = (await page.evaluate(MIC_ROW_VISIBLE)) as RowVisible;
  check(v1.ok && v1.last, "collapsed: the last row (Show all inputs) is completely visible, list at its end, no fade over it", v1);
  await page.keyboard.press("Enter");
  await sleep(1500);
  const l2 = (await page.evaluate(look)) as Look;
  check(DEVICES.every(([, n]) => l2.rows.includes(n)) && /Hide other inputs/.test(l2.showAll ?? ""), "Enter shows the hidden inputs too", l2);
  for (let k = 0; k < 60; k++) await page.keyboard.press("ArrowDown");
  await sleep(1000);
  const v2 = (await page.evaluate(MIC_ROW_VISIBLE)) as RowVisible;
  check(v2.ok && v2.last, "expanded: ↓ to the end shows the last input row completely", v2);
  await shot(page, "03i-mics-long-list");
  // Four players (taller cards, a shorter list): the end is still completely visible.
  for (let k = 0; k < 80; k++) await page.keyboard.press("ArrowUp");
  for (let k = 0; k < 3; k++) await page.keyboard.press("ArrowRight");
  for (let k = 0; k < 80; k++) await page.keyboard.press("ArrowDown");
  await sleep(1000);
  const v3 = (await page.evaluate(MIC_ROW_VISIBLE)) as RowVisible;
  check(v3.ok && v3.last, "4 players, expanded: the last input row is completely visible", v3);
  // Mouse wheel to the end: the list ends with the last row clear of the fade.
  await page.mouse.move(...(await page.evaluate("(() => { const r = document.querySelector('.mics-list').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()")) as [number, number]);
  await page.mouse.wheel(0, -4000);
  await sleep(600);
  await page.mouse.wheel(0, 4000);
  await sleep(1000);
  const wheel = (await page.evaluate(`(() => { const l = document.querySelector('.mics-list'); const r = l.lastElementChild.getBoundingClientRect(); const lr = l.getBoundingClientRect();
    return { toEnd: Math.round(l.scrollHeight - l.clientHeight - l.scrollTop), fade: l.classList.contains('fade-bottom'), gap: Math.round(lr.bottom - r.bottom) }; })()`)) as { toEnd: number; fade: boolean; gap: number };
  check(wheel.toEnd <= 1 && !wheel.fade && wheel.gap >= 3, "wheel to the end: the last row is completely visible, no fade", wheel);
  await page.keyboard.press("Escape");
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ug-e2e-data-"));
  const fixtureDir = mkdtempSync(path.join(tmpdir(), "ug-e2e-lib-"));
  const LEGACY = legacyFixture(fixtureDir);
  let appHandle: ElectronApplication | null = null;
  try {
    appHandle = await electron.launch({
      ...gameLaunch(["--automation", "--library", path.resolve(library!), "--library", fixtureDir, "--data-dir", dataDir, "--inactive", `--window-size=${size}`,
        // Never open the real microphones of the machine running the test.
        "--use-fake-device-for-media-stream"]),
      timeout: 60_000,
    });
    appHandle.process().stdout?.on("data", (d: Buffer) => process.env.E2E_VERBOSE && process.stdout.write(d));
    // The probe counts capture tracks and AudioContexts (resource leak checks below).
    await appHandle.context().addInitScript(LEAK_PROBE);
    const page = await gameWindow(appHandle);
    page.on("console", (m) => {
      if (m.type() === "error") console.log(`      [page error] ${m.text()}`);
    });
    page.on("pageerror", (e) => check(false, "no page exception", e.message));

    // Song select.
    // The scan runs in the background: wait until the list shows every indexed song.
    const count = await waitFor<string>(
      page,
      `Promise.all([fetch('/api/v1/songs?limit=1').then(r => r.json()), fetch('/api/v1/scan').then(r => r.json())]).then(([j, scan]) => {
         const t = ${countText} || '';
         return !scan.running && j.total > 2 && t === j.total + (j.total === 1 ? ' song' : ' songs') ? t : null;
       })`,
      120_000,
    );
    check(!!count, "song list loads (library + 3 fixture songs)", count ?? "no count");
    await sleep(1500); // covers
    await shot(page, "01-song-select");
    const preview = await waitFor<string>(page, "window.ugApp.select.preview.playingId", 5000);
    await sleep(1500);
    const pos = (await page.evaluate("window.ugApp.select.preview.position")) as number | null;
    const song0 = (await page.evaluate("window.ugApp.select.focused()")) as { preview_start_ms: number | null; notes_end_ms: number | null };
    const expectStart = (song0.preview_start_ms ?? (song0.notes_end_ms ?? 0) * 0.4) / 1000;
    check(!!preview && pos !== null && pos >= expectStart, "preview is audible from the preview start", { preview, pos, expectStart });

    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await sleep(900);
    const preview2 = await page.evaluate("window.ugApp.select.preview.playingId");
    check(!!preview2 && preview2 !== preview, "preview follows focus after navigating", { preview, preview2 });

    // Holding an arrow key (real key-repeat events): the view follows the focus on every frame.
    await page.keyboard.press("Home");
    await sleep(400);
    for (const [key, ms] of [["ArrowDown", 4000], ["ArrowUp", 3000], ["ArrowRight", 3000]] as const) {
      const r = await holdKey(page, key, ms);
      console.log(`      hold ${key} ${ms / 1000} s: focus ${r.focusFrom} -> ${r.focusTo}, ${r.repeats} repeats, frames ${r.frames} p50 ${r.p50} p95 ${r.p95} p99 ${r.p99} max ${r.max} ms (>25 ms: ${r.over25})`);
      check(r.outside === 0 && r.settled && r.focusTo !== r.focusFrom, `holding ${key}: the focused tile stays inside the viewport on every frame`, { outside: r.outside, worstPx: r.worstPx });
    }
    await shot(page, "01b-after-hold");

    // Shortcuts: Ctrl+M mutes the preview (remembered), Ctrl+R picks a random song.
    // Neither may reach the shell's menu (reload / minimise).
    await page.evaluate("window.__noReload = 1");
    await page.keyboard.press("Home");
    await sleep(900);
    await page.keyboard.press("Control+m");
    await sleep(600);
    const started0 = (await page.evaluate("window.ugApp.select.preview.started")) as number;
    await page.keyboard.press("ArrowRight");
    await sleep(900);
    await page.keyboard.press("ArrowRight");
    await sleep(900);
    const muted = (await page.evaluate(`({ muted: window.ugApp.select.preview.muted, playing: window.ugApp.select.preview.playingId,
      started: window.ugApp.select.preview.started, audios: [...document.querySelectorAll('audio')].length,
      label: document.querySelector('.preview-toggle')?.textContent, setting: window.ugSettings.value.previewMuted })`)) as Record<string, unknown>;
    check(muted.muted === true && muted.playing === null && muted.started === started0 && /off/.test(String(muted.label)), "Ctrl+M mutes the preview: nothing is fetched, the toolbar shows it", muted);
    await shot(page, "01c-preview-muted");
    const minimized = await appHandle.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized());
    check(!minimized && (await page.evaluate("window.__noReload")) === 1, "Ctrl+M / Ctrl+R do not minimise or reload the window");
    await page.evaluate("window.ugSettings.flush()");
    await page.evaluate("location.reload()").catch(() => {});
    await sleep(1000);
    await waitOrFail(page, `(${countText} || '').match(/songs?$/)`, "the song list after a reload", 30_000);
    await sleep(1200);
    const mutedAfter = (await page.evaluate("({ muted: window.ugApp.select.preview.muted, started: window.ugApp.select.preview.started })")) as Record<string, unknown>;
    check(mutedAfter.muted === true && mutedAfter.started === 0, "mute is remembered across restarts", mutedAfter);
    await page.keyboard.press("Control+m");
    const unmuted = await waitFor<string>(page, "window.ugApp.select.preview.playingId", 5000);
    check(!!unmuted, "Ctrl+M again plays the preview", unmuted);

    // Random song (whole library), then a reroll.
    const before = (await page.evaluate("window.ugApp.select.focusIndex")) as number;
    await page.keyboard.press("Control+r");
    await sleep(150);
    await shot(page, "01d-random-shuffle");
    await sleep(1100);
    const r1 = (await page.evaluate(`(() => { const s = window.ugApp.select; const f = s.focused(); const t = document.querySelector('.tile[data-i="' + s.focusIndex + '"]');
      const sc = document.querySelector('.grid-scroller').getBoundingClientRect(); const r = t?.getBoundingClientRect();
      return { i: s.focusIndex, id: f?.id, playable: f?.playable, inView: !!r && r.top >= sc.top - 1 && r.bottom <= sc.bottom + 1, focusedClass: !!t?.classList.contains('focused') }; })()`)) as { i: number; id: string; playable: boolean; inView: boolean; focusedClass: boolean };
    check(r1.i !== before && r1.playable && r1.inView && r1.focusedClass, "Ctrl+R focuses a random playable song and scrolls to it", { before, ...r1 });
    await shot(page, "01e-random-landed");
    await page.keyboard.press("Control+r");
    await sleep(1300);
    const r2 = (await page.evaluate("window.ugApp.select.focusIndex")) as number;
    check(r2 !== r1.i, "Ctrl+R again rerolls", { first: r1.i, second: r2 });

    // Search.
    await search(page, SEARCH);
    const abba = await page.evaluate(countText);
    const titles = await page.evaluate(
      "[...document.querySelectorAll('.tile-artist')].map(e => e.textContent).slice(0, 8)",
    );
    check(/^\d+ songs?$/.test(String(abba)) && abba !== count, "search narrows the list", { abba, titles });
    const clearUi = (await page.evaluate(`({ clear: (() => { const e = document.querySelector('.search-clear'); return !!e && e.getBoundingClientRect().width > 0; })(),
      hint: document.querySelector('.select-hints')?.textContent })`)) as { clear: boolean; hint: string };
    check(clearUi.clear && /Esc Clear search/.test(clearUi.hint), "an active search shows the × button and the Esc hint", clearUi);
    await shot(page, "02-search");

    // Random within the search: only songs of the current view.
    const abbaIds = (await page.evaluate(`fetch('/api/v1/songs?q=${encodeURIComponent(SEARCH)}&limit=500').then(r => r.json()).then(j => j.items.map(s => s.id))`)) as string[];
    const picks = new Set<string>();
    for (let k = 0; k < 3; k++) {
      await page.keyboard.press("Control+r");
      await sleep(1100);
      picks.add((await page.evaluate("window.ugApp.select.focused()?.id")) as string);
    }
    check([...picks].every((id) => abbaIds.includes(id)) && picks.size >= 2, "random picks respect the search", { picks: [...picks], matches: abbaIds.length });

    // The × button clears the search.
    await page.click(".search-clear");
    await sleep(600);
    const cleared = (await page.evaluate(`({ q: window.ugApp.select.query, count: ${countText}, clear: document.querySelector('.search-clear').getBoundingClientRect().width })`)) as { q: string; count: string; clear: number };
    check(cleared.q === "" && cleared.count === count && cleared.clear === 0, "clicking × clears the search", cleared);

    await namesakes(page);
    await originFilter(page, count!);
    await bigLibraryKeys(page);

    // Toolbar by keyboard: ↑ from the first row, → to Random / Preview / Microphones.
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await sleep(300);
    await shot(page, "02b-toolbar-random");
    const tb0 = (await page.evaluate("window.ugApp.select.focusIndex")) as number;
    await page.keyboard.press("Enter");
    await sleep(1300);
    const tb1 = (await page.evaluate("({ i: window.ugApp.select.focusIndex, zone: window.ugApp.select.zone })")) as { i: number; zone: string };
    check(tb1.i !== tb0 && tb1.zone === "grid", "toolbar Random button picks a song", { before: tb0, ...tb1 });
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    // (The origin filter, when shown, sits between Random and Preview.)
    const toMics = (await page.evaluate("window.ugApp.select.toolbar().indexOf('mics')")) as number;
    for (let k = 0; k < toMics; k++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await waitOrFail(page, `${screenName} === 'mics'`, "the mic setup", 5000);
    await sleep(1500);
    // Phones are listed first (their own section), then this computer's inputs.
    const micOrder = (await page.evaluate(`[...document.querySelectorAll('.mics-list > *')].map((e) =>
      e.classList.contains('mics-section') ? 'section:' + e.firstChild.textContent : e.classList.contains('mic-row') ? 'mic:' + (e.querySelector('.mic-kind')?.textContent === 'Phone' ? 'phone' : 'local') : e.className)`)) as string[];
    const iPhones = micOrder.indexOf("section:Phones");
    const iLocal = micOrder.findIndex((x) => x.startsWith("section:Inputs"));
    const firstLocal = micOrder.indexOf("mic:local");
    check(iPhones >= 0 && iPhones < iLocal && iLocal < firstLocal && !micOrder.slice(iLocal).includes("mic:phone"), "mic setup lists phones first, in their own section", micOrder);
    await shot(page, "03b-mic-setup-sections");

    // Keyboard-only walk through the mic setup: every control reachable with ↑↓, operable
    // with ←→ / typing, focus always visible, no wrapping.
    const focusInfo = `(() => { const els = [...document.querySelectorAll('.mics .focused')]; const f = els[0]; if (!f) return { n: 0 };
      const r = f.getBoundingClientRect(); const card = f.closest('.player-card');
      return { n: els.length, cls: f.className.split(' ')[0], label: (f.querySelector('.mic-field-label')?.textContent ?? f.querySelector('strong')?.textContent ?? '').trim(),
        card: card ? [...document.querySelectorAll('.player-card')].indexOf(card) : -1, key: window.ugApp.current.focusKey,
        visible: r.top >= 0 && r.bottom <= innerHeight && r.width > 0, hint: document.querySelector('.mics .key-hint')?.textContent }; })()`;
    type Focus = { n: number; cls: string; label: string; card: number; key: string | null; visible: boolean; hint: string };
    const slot = (i: number) => page.evaluate(`window.ugSettings.value.slots[${i}]`) as Promise<{ name: string; mic: string | null; difficulty: string }>;
    const steps: [string, Focus, boolean][] = [];
    const step = async (keys: string[], expect: (f: Focus) => boolean, what: string, shotName?: string) => {
      for (const k of keys) await page.keyboard.press(k);
      await sleep(250);
      const f = (await page.evaluate(focusInfo)) as Focus;
      const ok = f.n === 1 && f.visible && expect(f);
      steps.push([what, f, ok]);
      check(ok, `mic setup by keyboard: ${what}`, f);
      if (shotName) await shot(page, shotName);
      return f;
    };
    await step([], (f) => f.label === "Players" && /Number of players/.test(f.hint), "starts on Players, hint names the keys", "03c-mics-nav-players");
    await step(["ArrowRight"], (f) => f.label === "Players", "→ adds a player");
    check((await page.evaluate("window.ugSettings.value.players")) === 2, "→ on Players sets 2 players");
    await step(["ArrowDown"], (f) => f.label === "Name" && f.card === 0 && /Type the name/.test(f.hint), "↓ goes to player 1's name", "03d-mics-nav-name");
    for (let k = 0; k < 10; k++) await page.keyboard.press("Backspace");
    await page.keyboard.type("Ann", { delay: 20 });
    await step(["ArrowRight"], (f) => f.label === "Name" && f.card === 0, "→ on a name does nothing (no value to change)");
    await step(["Tab"], (f) => f.label === "Name" && f.card === 1 && /Tab/.test(f.hint), "Tab goes to player 2's name; the hint names Tab");
    for (let k = 0; k < 10; k++) await page.keyboard.press("Backspace");
    await page.keyboard.type("Bo", { delay: 20 });
    check((await slot(0)).name === "Ann" && (await slot(1)).name === "Bo", "typing edits the focused player's name", [(await slot(0)).name, (await slot(1)).name]);
    const mic0 = (await slot(1)).mic;
    await step(["ArrowDown"], (f) => f.label === "Microphone" && f.card === 1 && /Choose microphone/.test(f.hint), "↓ goes to player 2's microphone", "03e-mics-nav-mic");
    await step(["Shift+Tab"], (f) => f.label === "Microphone" && f.card === 0, "Shift+Tab: player 1's microphone (same field)");
    await step(["Shift+Tab"], (f) => f.label === "Microphone" && f.card === 1, "Shift+Tab wraps to player 2");
    await step(["ArrowRight"], (f) => f.label === "Microphone" && f.card === 1, "→ chooses another microphone");
    check((await slot(1)).mic !== mic0, "→ on Microphone changes player 2's mic", { before: mic0, after: (await slot(1)).mic });
    await step(["ArrowDown"], (f) => f.label === "Difficulty" && f.card === 1, "↓ goes to player 2's difficulty");
    const diffNote = (await page.evaluate("document.querySelector('.mics .mic-field.focused .mic-field-note')?.textContent")) as string;
    check(diffNote === "Up to 1 semitone off still counts", "Difficulty says what it means (Medium: up to 1 semitone off)", diffNote);
    await step(["ArrowLeft"], (f) => f.label === "Difficulty" && f.card === 1, "← changes the difficulty");
    check((await slot(1)).difficulty === "easy", "← on Difficulty: Medium -> Easy", (await slot(1)).difficulty);
    await step(["ArrowUp", "ArrowUp"], (f) => f.label === "Name" && f.card === 1, "↑↑ back to the same player's name (column kept)");
    await step(["ArrowDown", "ArrowDown", "ArrowDown"], (f) => f.cls === "mic-action" && /Start calibration/.test(f.hint), "↓ past the cards reaches Calibrate latency", "03f-mics-nav-calibrate");
    // From anywhere, Tab goes back into the player cards.
    await step(["Tab"], (f) => f.label === "Difficulty" && f.card === 0, "Tab from Calibrate goes to the next player's card (same field as last time)");
    await step(["ArrowDown"], (f) => f.cls === "mic-action", "back down to Calibrate latency");
    const firstIn = await step(["ArrowDown"], (f) => f.cls === "mic-value" && /^(Channel|Latency)$/.test(f.label), "↓ reaches the first input (one row per device)");
    if (firstIn.label === "Channel") {
      const dev = JSON.parse(firstIn.key!).device as string;
      await step(["ArrowRight"], (f) => f.label === "Channel", "→ on Channel: Right");
      check((await page.evaluate(`window.ugSettings.value.micChannels[${JSON.stringify(dev)}]`)) === "R", "the input's channel is now Right");
      await step(["ArrowLeft"], (f) => f.label === "Channel", "← back to Left");
      await step(["ArrowDown"], (f) => f.label === "Latency", "↓ from Channel to the same input's Latency");
    }
    const k0 = JSON.parse((await page.evaluate("window.ugApp.current.focusKey")) as string).key as string;
    await step(["ArrowRight"], (f) => f.label === "Latency", "→ on Latency changes it", "03g-mics-nav-latency");
    check((await page.evaluate(`window.ugSettings.mic(${JSON.stringify(k0)}).offsetMs`)) === 5, "→ adds 5 ms latency to the focused input");
    const last = await step(Array(20).fill("ArrowDown"), (f) => f.cls === "mic-value" || f.cls === "mic-showall", "↓ to the last input (scrolled into view)", "03h-mics-nav-last");
    await sleep(800);
    const lastVis = (await page.evaluate(MIC_ROW_VISIBLE)) as RowVisible;
    check(lastVis.ok && lastVis.last, "the last input row is completely visible (list at its end, clear of the fade)", lastVis);
    await step(["ArrowDown"], (f) => f.key === last.key, "↓ on the last input stays there (no wrap)");
    await step(Array(30).fill("ArrowUp"), (f) => f.label === "Players", "↑ all the way back to Players (no wrap)");
    await step(["ArrowUp"], (f) => f.label === "Players", "↑ on Players stays there");
    await step(["ArrowLeft"], (f) => f.label === "Players", "← back to 1 player");
    check((await page.evaluate("window.ugSettings.value.players")) === 1, "← on Players sets 1 player");
    const minPlayers = await soundsOf(page, async () => {
      await page.keyboard.press("ArrowLeft");
      await sleep(250);
    });
    checkDenied(minPlayers, "← on Players at 1", { players: await page.evaluate("window.ugSettings.value.players") });
    await page.keyboard.press("Escape");
    await sleep(500);
    check((await page.evaluate(screenName)) === "select", "back to song select");

    // Unplayable song.
    await search(page, "unplayabletest");
    await sleep(800);
    const blocked = await page.evaluate("document.querySelector('.detail-blocked')?.textContent");
    check(!!blocked, "unplayable song shows the reason", blocked ?? "none");
    await shot(page, "03-unplayable");
    // "Can't do that" (theme/ui-sounds.ts): Enter on the unplayable song; Enter and Ctrl+R
    // with a search that finds nothing.
    const unplayable = await soundsOf(page, async () => {
      await page.keyboard.press("Enter");
      await sleep(300);
    });
    checkDenied(unplayable, "Enter on an unplayable song", { screen: await page.evaluate(screenName) });
    check((await page.evaluate(screenName)) === "select", "Enter on an unplayable song stays on song select");
    await search(page, "zzqx no such song");
    const noResults = await soundsOf(page, async () => {
      await page.keyboard.press("Enter");
      await sleep(300);
    });
    checkDenied(noResults, "Enter on a search without results", { total: await page.evaluate("window.ugApp.select.list?.total") });
    const noRandom = await soundsOf(page, async () => {
      await page.keyboard.press("Control+R");
      await sleep(300);
    });
    checkDenied(noRandom, "Ctrl+R on an empty list");

    await previews(page);

    // Settings.
    await page.keyboard.press("F10");
    await sleep(400);
    check((await page.evaluate(screenName)) === "settings", "F10 opens settings");
    // ← on "Song folder" (an action, no value to change): refused.
    checkDenied(
      await soundsOf(page, async () => {
        await page.keyboard.press("ArrowLeft");
        await sleep(250);
      }),
      "← on Settings → Song folder",
    );
    const avRow = (await page.evaluate("[...document.querySelectorAll('.settings-row .settings-label')].findIndex(e => e.textContent === 'A/V offset')")) as number;
    for (let k = 0; k < avRow; k++) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await sleep(800);
    await shot(page, "04-settings");
    await page.keyboard.press("Escape");
    await sleep(800);
    const saved = await page.evaluate("fetch('/api/v1/settings').then(r => r.json())");
    check((saved as { avOffsetMs?: number }).avOffsetMs === 15, "A/V offset is saved on the server", saved);

    // Sing a song with video.
    await search(page, SONG);
    await page.keyboard.press("Enter");
    await sleep(300);
    const singState = () => page.evaluate("window.ugApp.current?.state ?? null");
    // Title card: watch every frame from the start: big card, then the corner label, which
    // must never cover a lane or the lyrics, and no big card once the lead-in begins.
    await page.evaluate(`(() => {
      const st = window.__title = { frames: 0, bigAfterLeadIn: 0, cornerOverlap: 0, bigUntilMs: null, cornerSeen: false, run: true };
      const hit = (a, b) => a.left < b.x + b.w && a.right > b.x && a.top < b.y + b.h && a.bottom > b.y;
      const f = () => {
        if (!st.run) return;
        requestAnimationFrame(f);
        const s = window.ugApp.current;
        if (!s || s.state !== 'playing' || !s.renderer) return;
        st.frames++;
        const t = s.engine.songTimeMs();
        const big = document.querySelector('.title-card:not(.fade-out)');
        if (big) st.bigUntilMs = t;
        if (big && t >= s.timeline.firstNoteMs - 4000) st.bigAfterLeadIn++;
        const c = document.querySelector('.title-corner');
        if (c) {
          st.cornerSeen = true;
          const r = c.getBoundingClientRect();
          const rects = [...s.renderer.lanes.map((l) => l.rect), ...s.renderer.panels.map((p) => p.rect)];
          if (rects.some((x) => hit(r, x))) st.cornerOverlap++;
        }
      };
      requestAnimationFrame(f);
    })()`);
    const started = await waitFor(page, "window.ugApp.current?.state === 'playing'", 30_000);
    check(!!started, `"${SONG}" starts playing`, await singState());
    await sleep(1200);
    await shot(page, "05-sing-title-card");
    await sleep(2600);
    const tc = (await page.evaluate(`({ big: !!document.querySelector('.title-card:not(.fade-out)'), corner: !!document.querySelector('.title-corner'),
      t: window.ugApp.current.engine.songTimeMs(), start: window.ugApp.current.startMs })`)) as { big: boolean; corner: boolean; t: number; start: number };
    check(!tc.big && tc.corner && tc.t - tc.start < 4500, "title card settles into the corner label within ~3 s", tc);
    await shot(page, "05b-sing-title-corner");
    const bgKind = await page.evaluate("window.ugApp.current.background?.kind");
    check(bgKind === "video", "background is the video", bgKind);
    // Skip the intro if offered, then watch lyrics/highway advance.
    const canSkip = await page.evaluate("document.querySelector('.sing-hint.visible') !== null");
    if (canSkip) {
      await page.keyboard.press("Enter");
      await sleep(500);
    }
    const t0 = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
    const first = (await page.evaluate("window.ugApp.current.timeline.firstNoteMs")) as number;
    check(!canSkip || t0 > first - 4000, "skip intro jumps close to the first note", { canSkip, t0, first });
    await sleep(Math.max(0, first - t0) + 6000);
    const t1 = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
    const lineIdx = await page.evaluate("window.ugApp.current.renderer.cursors[0].i");
    check(t1 > t0 + 5000 && (lineIdx as number) >= 1, "song time and lyric line advance", { t0, t1, lineIdx });
    const title = (await page.evaluate("(() => { const st = window.__title; st.run = false; return { ...st, corner: !!document.querySelector('.title-corner') }; })()")) as Record<string, unknown>;
    check(title.frames as number > 100 && title.bigAfterLeadIn === 0 && title.cornerOverlap === 0 && !!title.cornerSeen && !!title.corner,
      "title card: never big after the lead-in begins, corner label never over lanes/lyrics and stays for the song", title);
    // Song overview at the bottom edge, below the lyrics.
    const ov = (await page.evaluate(`(() => { const r = window.ugApp.current.renderer; const c = r.canvas.getBoundingClientRect();
      return { overview: r.overviewRect, h: c.height, lyricsBottom: Math.max(...r.panels.map((p) => p.rect.y + p.rect.h)), lanesBottom: Math.max(...r.lanes.map((l) => l.rect.y + l.rect.h)) }; })()`)) as
      { overview: { y: number; h: number }; h: number; lyricsBottom: number; lanesBottom: number };
    check(Math.abs(ov.overview.y + ov.overview.h - ov.h) < 1 && ov.lyricsBottom <= ov.overview.y + 0.5 && ov.lanesBottom < ov.overview.y && ov.overview.h < ov.h * 0.08,
      "song overview is a slim strip at the bottom edge, below the lyrics", ov);
    await shot(page, "06-sing-lyrics");
    await sleep(2500);
    await shot(page, "07-sing-lyrics-later");

    // Space: pause in place (no menu), Space resumes; Esc opens the menu from there.
    await page.keyboard.press("Space");
    await sleep(400);
    const qp = (await page.evaluate(`({ state: window.ugApp.current.state, playing: window.ugApp.current.engine.playing,
      menu: !!document.querySelector('.pause-menu'), chip: !!document.querySelector('.pause-chip'), t: window.ugApp.current.engine.songTimeMs() })`)) as
      { state: string; playing: boolean; menu: boolean; chip: boolean; t: number };
    check(qp.state === "paused" && !qp.playing && !qp.menu && qp.chip, "Space pauses in place: no menu, a small paused chip", qp);
    await shot(page, "07b-space-paused");
    await sleep(800);
    const tq = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
    await page.keyboard.press("Space");
    await sleep(1200);
    const qr = (await page.evaluate(`({ state: window.ugApp.current.state, chip: !!document.querySelector('.pause-chip'), t: window.ugApp.current.engine.songTimeMs() })`)) as
      { state: string; chip: boolean; t: number };
    check(Math.abs(tq - qp.t) < 50 && qr.state === "playing" && !qr.chip && qr.t > qp.t + 900, "Space resumes from the same position", { paused: qp.t, stillPaused: tq, resumed: qr });
    await page.keyboard.press("Space");
    await sleep(300);
    await page.keyboard.press("Escape");
    await sleep(300);
    const qm = (await page.evaluate(`({ state: window.ugApp.current.state, menu: !!document.querySelector('.pause-menu'), chip: !!document.querySelector('.pause-chip') })`)) as
      { state: string; menu: boolean; chip: boolean };
    check(qm.state === "paused" && qm.menu && !qm.chip, "Esc while paused by Space opens the pause menu", qm);
    await page.keyboard.press("Enter");
    await sleep(500);
    check((await singState()) === "playing", "Resume from that menu plays again");

    // Pause, resume, quit.
    await page.keyboard.press("Escape");
    await sleep(400);
    check((await singState()) === "paused" && !(await page.evaluate("window.ugApp.current.engine.playing")), "Esc pauses");
    await shot(page, "08-pause-menu");
    const tp = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
    await page.keyboard.press("Enter");
    await sleep(1500);
    const tr = (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
    check((await singState()) === "playing" && tr > tp + 1000, "Resume continues from the pause position", { tp, tr });
    await page.keyboard.press("Escape");
    await sleep(300);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await sleep(600);
    check((await page.evaluate(screenName)) === "select", "Quit returns to song select");

    // Legacy (MPEG-1/MPEG-4 AVI) video falls back to an image.
    await search(page, LEGACY);
    await page.keyboard.press("Enter");
    const started2 = await waitFor(page, "window.ugApp.current?.state === 'playing'", 30_000);
    await sleep(1500);
    const legacy = await page.evaluate(
      "({ kind: window.ugApp.current.background?.kind, problem: window.ugApp.current.background?.videoProblem, video: !!window.ugApp.current.background?.video })",
    );
    check(!!started2 && (legacy as { kind: string }).kind !== "video", "legacy video falls back to a still image", legacy);
    await shot(page, "09-legacy-video-fallback");
    await page.keyboard.press("Escape");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await sleep(500);

    // Audio the browser cannot decode (MPEG Layer II in an .mp3): flagged by the scan, so
    // song select explains it and does not start the song.
    await search(page, UNDECODABLE);
    await sleep(800);
    const conv = (await page.evaluate("document.querySelector('.detail-blocked')?.textContent ?? null")) as string | null;
    const tile = await page.evaluate("document.querySelector('.tile.focused .tile-blocked, .tile .tile-blocked')?.textContent ?? null");
    check(!!conv && /Needs conversion/.test(conv) && /Layer II/.test(conv) && tile === "Needs conversion", "MPEG Layer II audio is marked as needing conversion", { conv, tile });
    await shot(page, "09b-needs-conversion");
    await page.keyboard.press("Enter");
    await sleep(800);
    check((await page.evaluate(screenName)) === "select", "a song that needs conversion does not start");

    // Play to the end: jump to 4 s before the end, expect the results screen.
    await search(page, SONG);
    await page.keyboard.press("Enter");
    await waitOrFail(page, "window.ugApp.current?.state === 'playing'", `"${SONG}" playing`, 30_000);
    await page.evaluate(`(async () => { const s = window.ugApp.current; await s.engine.complete; return s.engine.seek(Math.min(s.engine.durationMs, s.endMs) - 4000); })()`);
    const results = await waitFor(page, `${screenName} === 'results'`, 15_000);
    check(!!results, "end of song shows results");
    await sleep(500);
    await shot(page, "10-results");
    await page.keyboard.press("Enter");
    await sleep(600);
    check((await page.evaluate(screenName)) === "select", "Results return to song select");

    // Leaving the results just as their music starts (play() still pending) silences it.
    await search(page, SONG);
    await page.keyboard.press("Enter");
    await waitOrFail(page, "window.ugApp.current?.state === 'playing'", `"${SONG}" playing`, 30_000);
    await page.evaluate(`(async () => { const s = window.ugApp.current; await s.engine.complete; return s.engine.seek(Math.min(s.engine.durationMs, s.endMs) - 2000); })()`);
    const caught = await waitFor<boolean>(page, "(() => { const a = window.ugApp.current?.music?.audio; if (a) window.__ra = a; return !!a; })()", 20_000);
    await page.keyboard.press("Enter");
    check(!!caught, "the results music starts");
    await sleep(2500);
    const ra = (await page.evaluate("({ screen: " + screenName + ", paused: !window.__ra || window.__ra.paused, src: window.__ra?.getAttribute('src') ?? null })")) as { screen: string; paused: boolean; src: string | null };
    check(ra.screen === "select" && ra.paused && ra.src === null, "leaving the results as their music starts: it stops and is released (no music over song select)", ra);

    // Multi-lane layouts (no microphones: lanes only show the target notes).
    for (const [players, song] of [[2, DUET], [4, SONG]] as const) {
      await page.evaluate(`fetch('/api/v1/settings').then(r => r.json()).then(s => fetch('/api/v1/settings', {method: 'PUT', body: JSON.stringify({...s, players: ${players}, avOffsetMs: 0})}))`);
      await page.evaluate("location.reload()").catch(() => {});
      await sleep(1000);
      await waitFor<string>(page, `(${countText} || '').match(/songs?$/) && ${countText}`, 30_000);
      await search(page, song);
      await page.keyboard.press("Enter");
      // Duets first ask who sings which part (default: alternating); Enter starts.
      const st = await waitFor<string>(page, "['playing', 'parts'].includes(window.ugApp.current?.state) && window.ugApp.current.state", 30_000);
      if (st === "parts") {
        await sleep(300);
        await shot(page, "11-duet-parts");
        await page.keyboard.press("Enter");
        await waitOrFail(page, "window.ugApp.current?.state === 'playing'", "the duet playing", 10_000);
      }
      await page.evaluate(`(() => { const s = window.ugApp.current; return s.engine.seek(s.timeline.firstNoteMs + 20000); })()`);
      await sleep(2500);
      const lanes = (await page.evaluate("window.ugApp.current.players.map(p => p.track)")) as number[];
      const tracks = (await page.evaluate("window.ugApp.current.timeline.tracks.length")) as number;
      check(lanes.length === players, `${players}-player layout`, { lanes, tracks });
      if (song === DUET) check(tracks === 2 && lanes[0] === 0 && lanes[1] === 1, "duet: each lane shows its own voice", { lanes, tracks });
      await shot(page, `11-sing-${players}-players`);
      await page.keyboard.press("Escape");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await sleep(500);
    }
    await longDeviceList(appHandle, page);
    await leakChecks(page);
  } finally {
    if (appHandle) await closeApp(appHandle);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
  const failures = failureCount();
  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

void main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
