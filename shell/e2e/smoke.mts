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
 * Featured artists ("Sticky Feet Serenade (feat. Kip Moonwater)") show on the artist line;
 * "Known from" comes from #ULTRAGECKO-FROM; #TAGS keywords are in the details, not on tiles.
 *
 * Filters: one toolbar control ("Filter", or the active filters). Ctrl+D cycles duets,
 * Ctrl+T the tags, Ctrl+O whose library, without opening anything; Ctrl+F opens the
 * panel (↑↓ rows, ←→ change, live list, Esc closes). Counts against the API, random picks
 * within the filters; Esc clears the search, then every filter in one step. The toolbar's
 * children never overlap or leave the bar at 1024×640, 1280×720, 1366×768 and 1920×1080,
 * idle and with long filters, a five-digit count and the update note; and nothing in the
 * bar (nor the list's top) moves or changes size as filters are chosen, combined or cleared.
 */
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { holdKey } from "./hold-scroll.mts";
import { check, closeApp, failureCount, gameLaunch, gameWindow, library as chooseLibrary, opt, ROOT, setSingers, sleep, waitFor, waitOrFail } from "./lib.mts";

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

/**
 * Searches for `text` and selects the first match: Esc (clears a search; with none, goes to
 * the toolbar), typing (in the list it stays there, from the toolbar it fills the search
 * field, which keeps the focus), then ↓ into the list when the search field has the focus.
 */
async function search(page: Page, text: string): Promise<void> {
  await page.keyboard.press("Escape"); // clear
  await sleep(200);
  await page.keyboard.type(text, { delay: 30 });
  await sleep(700);
  if ((await page.evaluate("window.ugApp.select.zone")) === "toolbar") {
    await page.keyboard.press("ArrowDown");
    await sleep(300);
  }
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

type Tag = { kind: string; text: string };
type Tagged = { id: string; title: string; display_title: string; artist: string; duet: boolean; tags: Tag[]; editions: string[] };
const tagLine = (s: { tags: Tag[] }) => s.tags.map((t) => t.text).join("|");

/**
 * Song tags (see the header): the API's tags on the demo library, the chips on every tile in
 * view and in the details panel, display titles, search. Leaves the search cleared.
 */
async function songTags(page: Page): Promise<void> {
  const all = (await page.evaluate("fetch('/api/v1/songs?limit=500').then(r => r.json()).then(j => j.items)")) as Tagged[];
  const byId = new Map(all.map((s) => [s.id, s]));
  if (demo) {
    const tagged = all
      .filter((s) => s.tags.length)
      .map((s) => `${s.display_title}: ${tagLine(s)}`)
      .sort();
    const want = [
      "Duet for Two Teacups: Duet",
      "Hello Again, Hello: Duet",
      "Paper Moon Radio: Live",
      "Slow Blink: Duet",
      "Two Lights: Duet",
      "Dandelion Drive: English",
      "Dandelion Drive: Spanish",
      "Glasshouse Lullaby: Known from The Moonlit Terrarium",
    ].sort();
    check(JSON.stringify(tagged) === JSON.stringify(want), "demo library: duets, the live version and the language pair carry tags, nothing else does", tagged);
    const fern = all.find((s) => s.display_title === "Electric Fern");
    check(!!fern && fern.tags.length === 0 && fern.editions.length === 1, "a noisy #EDITION is no tag", fern);
    const feet = all.find((s) => s.title.startsWith("Sticky Feet Serenade")) as (Tagged & { display_artist: string }) | undefined;
    check(feet?.display_title === "Sticky Feet Serenade" && feet.display_artist === "Mona Glasswing feat. Kip Moonwater" && feet.tags.length === 0,
      "a featured artist moves from the title to the artist line", feet);
    const blink = all.filter((s) => s.display_title === "Slow Blink");
    check(blink.length === 2 && blink.some((s) => s.title === "Slow Blink [DUET]"), "the [DUET] marker is gone from the shown title, kept in the title", blink);
  }
  // Every tile in view: chips exactly where the song has tags, the shown title.
  const tiles = `[...document.querySelectorAll('.tile[data-id]:not([data-id=""])')].map(t => ({ id: t.dataset.id,
    title: t.querySelector('.tile-title')?.textContent ?? '', artist: t.querySelector('.tile-artist-name, .tile-artist')?.firstChild?.textContent ?? '', tags: [...t.querySelectorAll('.tile-tags .tag')].map(c => c.textContent).join('|'),
    h: Math.round(t.getBoundingClientRect().height), tagClip: (() => { const l = t.querySelector('.tile-tags'); return l ? l.scrollWidth - l.clientWidth : 0; })() }))`;
  type T = { id: string; title: string; artist: string; tags: string; h: number; tagClip: number };
  const wrong = (list: T[]) =>
    list.filter((t) => {
      const s = byId.get(t.id) as (Tagged & { display_artist: string }) | undefined;
      return !s || tagLine(s) !== t.tags || s.display_title !== t.title || (s.display_artist || s.artist || "Unknown artist") !== t.artist;
    });
  const first = (await page.evaluate(tiles)) as T[];
  check(first.length > 0 && wrong(first).length === 0, "tiles show their song's tags as chips (none without tags) and the shown title", wrong(first));
  for (const [q, what] of demo
    ? ([["slow blink", "the solo and the [DUET] chart"], ["paper moon", "the studio and the live chart"], ["dandelion", "the language pair"], ["sticky feet", "the featured artist"], ["glasshouse", "known from a musical"]] as const)
    : []) {
    await search(page, q);
    await sleep(800); // covers
    const found = (await page.evaluate(tiles)) as T[];
    const heights = new Set(found.map((t) => t.h));
    check(found.length === (q === "sticky feet" || q === "glasshouse" ? 1 : 2) && wrong(found).length === 0 && heights.size === 1 && found.every((t) => t.tagClip <= 0),
      `"${q}": ${what}, tags whole on the tile, every tile the same height`, found);
    if (q === "slow blink") await shot(page, "02e-song-tags");
    if (q === "glasshouse") await shot(page, "02e-song-tags-known-from");
  }
  if (demo) {
    // The duet's detail panel: chips after the artist; the noisy edition only as a quiet fact.
    await search(page, "slow blink duet");
    const d = (await page.evaluate(`({ title: document.querySelector('.detail-title')?.textContent, tags: [...document.querySelectorAll('.detail-tags .tag')].map(c => c.textContent).join('|'),
      accent: !!document.querySelector('.detail .chip.accent') })`)) as Record<string, unknown>;
    check(d.title === "Slow Blink" && d.tags === "Duet" && !d.accent, "details panel: shown title, the Duet chip after the artist", d);
    await search(page, "[duet]");
    const n = (await page.evaluate("window.ugApp.select.list.total")) as number;
    check(n >= 1, "a search for the stripped marker still finds the song", n);
    await search(page, "noisy");
    await search(page, "party pack");
    const fern = (await page.evaluate(`({ total: window.ugApp.select.list.total, title: document.querySelector('.detail-title')?.textContent, tags: document.querySelectorAll('.detail-tags .tag').length,
      meta: document.querySelector('.detail-meta')?.textContent ?? '', tile: document.querySelector('.tile .tile-tags')?.textContent ?? null })`)) as Record<string, unknown>;
    check(fern.total === 1 && fern.title === "Electric Fern" && fern.tags === 0 && fern.tile === null && /Edition: Party Pack Vol\. 3/.test(String(fern.meta)),
      "a noisy #EDITION: searchable, no chip anywhere, a quiet Edition fact in the panel", fern);
    await shot(page, "02f-edition-fact");
    // Featured artist and "known from": searchable; #TAGS: in the details, never on a tile.
    await search(page, "kip moonwater");
    check((await page.evaluate("window.ugApp.select.focused()?.display_title")) === "Sticky Feet Serenade", "the featured artist is searchable");
    await search(page, "moonlit terrarium");
    check((await page.evaluate("window.ugApp.select.focused()?.display_title")) === "Glasshouse Lullaby", "the \"known from\" name is searchable");
    await search(page, "tin roof");
    await sleep(500);
    const kw = (await page.evaluate(`({ meta: document.querySelector('.detail-meta')?.textContent ?? '', tile: document.querySelector('.tile .tile-tags')?.textContent ?? null })`)) as { meta: string; tile: string | null };
    check(/Tags: Christmas, Campfire Singalongs/.test(kw.meta) && kw.tile === null, "#TAGS keywords: in the details panel, not on the tile", kw);
    await search(page, "duet");
    const duets = (await page.evaluate("fetch('/api/v1/songs?duet=true&limit=1').then(r => r.json()).then(j => j.total)")) as number;
    const found = (await page.evaluate("window.ugApp.select.list.total")) as number;
    check(found >= duets && duets === 4, "searching \"duet\" finds every duet", { found, duets });
  }
  await page.keyboard.press("Escape");
  await sleep(600);
}

const SEL = "window.ugApp.select";
/** The toolbar's state: the Filter control, the filters, the count, overlaps. */
const BAR = `(() => { const bar = document.querySelector('.select-bar'); const b = document.querySelector('.tool.filter'); const br = bar.getBoundingClientRect();
  const kids = [...bar.children].filter(e => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0 && !e.classList.contains('bar-spacer'));
  const rects = kids.map(e => ({ cls: e.className, r: e.getBoundingClientRect() }));
  const overlaps = []; for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) { const a = rects[i].r, c = rects[j].r;
    if (a.left < c.right - 0.5 && c.left < a.right - 0.5 && a.top < c.bottom - 0.5 && c.top < a.bottom - 0.5) overlaps.push(rects[i].cls + ' / ' + rects[j].cls); }
  const outside = rects.filter(({ r }) => r.left < br.left - 0.5 || r.right > br.right + 0.5 || r.top < br.top - 0.5 || r.bottom > br.bottom + 0.5).map(x => x.cls);
  const clipped = [...bar.querySelectorAll('.tool, .song-count')].filter(e => getComputedStyle(e).display !== 'none' && e.scrollHeight > e.clientHeight + 1).map(e => e.className);
  const cut = [...bar.querySelectorAll('.tool, .filter-word')].filter(e => getComputedStyle(e).display !== 'none' && e.scrollWidth > e.clientWidth + 1).map(e => e.className);
  const fl = document.querySelector('.filter-label'); const labelCut = fl.scrollWidth > fl.clientWidth + 1;
  const label = document.querySelector('.filter-label'); const lr = label.getBoundingClientRect();
  const s = ${SEL};
  return { text: b.textContent, active: b.classList.contains('active'), open: s.filterOpen, duet: s.duet, keyword: s.keyword, origin: s.origin,
    total: s.list?.loaded ? s.list.total : -1, count: document.querySelector('.song-count')?.textContent ?? '', overlaps, outside, clipped, cut, labelCut,
    oneLine: lr.height < parseFloat(getComputedStyle(label).fontSize) * 2, size: innerWidth + 'x' + innerHeight }; })()`;
type Bar = { text: string; active: boolean; open: boolean; duet: boolean | null; keyword: string | null; origin: string | null; total: number; count: string;
  overlaps: string[]; outside: string[]; clipped: string[]; cut: string[]; labelCut: boolean; oneLine: boolean; size: string };
/** No toolbar child overlaps another or leaves the bar; every label but the filters' names is whole. */
const fits = (b: Bar) => b.overlaps.length === 0 && b.outside.length === 0 && b.clipped.length === 0 && b.cut.length === 0 && b.oneLine;
/**
 * Where everything in the toolbar is (every element in it, by document order, with its
 * box; not the filter panel, not the names inside the Filter control, which change by
 * design) and where the list starts: filters must never move any of it.
 */
const LAYOUT = `(() => { const bar = document.querySelector('.select-bar'); const r = (e) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].map(v => v.toFixed(1)).join(','); };
  const o = {}; [...bar.querySelectorAll('*')].filter(e => !e.closest('.filter-panel') && !e.closest('svg') && !e.closest('.filter-label')).forEach((e, i) => { o[i + ' ' + e.classList[0]] = r(e); });
  o.grid = r(document.querySelector('.grid-scroller')); return o; })()`;
type Layout = Record<string, string>;
/** The boxes of `now` that differ from `base` ("" when nothing moved). */
const moved = (base: Layout, now: Layout) =>
  Object.keys({ ...base, ...now }).filter((k) => base[k] !== now[k]).map((k) => `${k}: ${base[k]} → ${now[k]}`).join("; ");

/**
 * Ctrl+R from the start state (search field focused, no song selected) with a search that has
 * nothing playable, then one without results: refused, and the search field keeps the focus
 * (also while the pick is looked for), so ↓ goes onto the first song as usual. Leaves the
 * start state as it was (search cleared, search field focused).
 */
async function randomFromSearch(page: Page, startExpr: string): Promise<void> {
  type St = { zone: string; i: number; searchFocused: boolean; tiles: number; hint: string };
  const state = async () => (await page.evaluate(startExpr)) as St;
  const atSearch = (s: St) => s.zone === "toolbar" && s.i === -1 && s.searchFocused && s.tiles === 0 && /↓ Browse/.test(s.hint) && !/Enter Sing/.test(s.hint);
  for (const [q, what] of [["unplayabletest", "nothing playable"], ["zzqx no such song", "no results"]] as const) {
    await page.keyboard.type(q, { delay: 20 });
    await waitFor(page, `window.ugApp.select.list?.loaded && window.ugApp.select.query === ${JSON.stringify(q)}`, 5000);
    await sleep(300);
    const matches = (await page.evaluate(`fetch('/api/v1/songs?q=${encodeURIComponent(q)}&limit=500').then(r => r.json()).then(j => j.items.map(s => s.playable))`)) as boolean[];
    let mid: St | null = null;
    const sounds = await soundsOf(page, async () => {
      await page.keyboard.press("Control+r");
      mid = await state();
      await sleep(600);
    });
    const after = await state();
    // Nothing playable: the shuffle sound, then the refusal (the list was searched first);
    // no results: refused at once.
    if (!matches.length) checkDenied(sounds, `Ctrl+R from the search field, ${what}`);
    else if (sounds === null) console.log(`      audio not running: Ctrl+R from the search field, ${what} not checked`);
    else check(JSON.stringify(sounds) === '["random","deny"]', `Ctrl+R from the search field, ${what}: shuffle sound, then refused`, { sounds });
    check(!matches.some(Boolean) && atSearch(mid!) && atSearch(after), `Ctrl+R from the search field, ${what}: the search field keeps the focus, no song selected`, { matches, mid, after });
    await page.keyboard.press("ArrowDown");
    await sleep(300);
    const down = await state();
    check(matches.length ? down.zone === "grid" && down.i === 0 && down.tiles === 1 : atSearch(down), `then ↓ ${matches.length ? "selects the first song" : "is refused (nothing to go to)"}`, down);
    if (down.zone === "grid") await page.keyboard.press("ArrowUp"); // back to the search field
    await page.keyboard.press("Escape"); // clears the search
    await sleep(600);
  }
  check(atSearch(await state()), "back at the start state (search field focused, no song selected)", await state());
}

/**
 * Filters (see the header): the toolbar control, Ctrl+D / Ctrl+T / Ctrl+O, the panel,
 * counts, random picks and search inside them, Esc. Leaves every filter off.
 */
async function filters(page: Page, fullCount: string): Promise<void> {
  const total = async (q: string) => (await page.evaluate(`fetch('/api/v1/songs?limit=1&${q}').then(r => r.json()).then(j => j.total)`)) as number;
  const keywords = (await page.evaluate("fetch('/api/v1/keywords').then(r => r.json()).then(j => j.items)")) as { value: string; count: number }[];
  const origins = (await page.evaluate("fetch('/api/v1/origins').then(r => r.json()).then(j => j.items)")) as { value: string; count: number }[];
  const bar = async () => (await page.evaluate(BAR)) as Bar;
  const settled = async (want: string) => (await waitFor<Bar>(page, `(() => { const b = ${BAR}; return ${want} && b.total >= 0 ? b : null; })()`, 10_000)) ?? (await bar());
  const idle = await bar();
  check(idle.text === "Filter" && !idle.active && fits(idle) && /Ctrl F/.test((await page.evaluate("document.querySelector('.select-hints').textContent")) as string),
    "one Filter control in the toolbar (Ctrl F hint), the bar fits", idle);
  // Nothing in the bar (nor the list's top) moves as filters change: compared after each step.
  const layout0 = (await page.evaluate(LAYOUT)) as Layout;
  const shifts: string[] = [];
  const still = async (what: string) => {
    const m = moved(layout0, (await page.evaluate(LAYOUT)) as Layout);
    if (m) shifts.push(`${what}: ${m}`);
  };
  // The detail panel names the focused song's origins ("From Juno").
  if (origins.length) {
    await page.keyboard.press("Home");
    await sleep(500);
    const detail = (await page.evaluate(`({ origins: ${SEL}.focused()?.origins, meta: document.querySelector('.detail-meta')?.textContent ?? '' })`)) as { origins: string[]; meta: string };
    check(detail.origins.length > 0 && detail.origins.every((o) => detail.meta.includes(o)), "the detail panel names the song's origins", detail);
  }
  // Ctrl+D: All → Duets → No duets → All, without opening the panel.
  const duets = await total("duet=true");
  const solos = await total("duet=false");
  const seen: Bar[] = [];
  for (const want of [true, false, null]) {
    await page.keyboard.press("Control+d");
    seen.push(await settled(`b.duet === ${JSON.stringify(want)}`));
    await still(`Ctrl+D → ${seen[seen.length - 1].text}`);
  }
  check(
    seen[0].text === "Filter: Duets" && seen[0].active && seen[0].total === duets && !seen[0].open &&
      seen[1].text === "Filter: No duets" && seen[1].total === solos && seen[2].text === "Filter" && !seen[2].active && seen[2].total === duets + solos && seen.every(fits),
    "Ctrl+D cycles Duets → No duets → all songs; the control names it; the list follows",
    { seen, duets, solos },
  );
  // Ctrl+T: each tag in turn, then all songs.
  if (keywords.length) {
    const tags: Bar[] = [];
    for (const k of [...keywords, null]) {
      await page.keyboard.press("Control+t");
      tags.push(await settled(`b.keyword === ${JSON.stringify(k?.value ?? null)}`));
      await still(`Ctrl+T → ${tags[tags.length - 1].text}`);
    }
    check(tags.every((b, i) => (keywords[i] ? b.text === `Filter: ${keywords[i].value}` && b.total === keywords[i].count : b.text === "Filter")) && tags.every(fits),
      "Ctrl+T cycles the library's tags, the counts are the tags' songs", tags.map((b) => [b.text, b.total]));
  } else {
    await page.keyboard.press("Control+t");
    await sleep(300);
    check((await bar()).text === "Filter", "no tags in the library: Ctrl+T is refused, no tag filter");
  }
  if (demo) {
    check(JSON.stringify(keywords.map((k) => [k.value, k.count])) === JSON.stringify([["Campfire Singalongs for Long Winter Evenings", 1], ["Christmas", 4]]),
      "demo library: two tags, Christmas on four songs (compared without case)", keywords);
  }
  // Ctrl+O: each origin ("Library: …"), then everyone.
  if (origins.length >= 2) {
    const by: Bar[] = [];
    for (const o of [...origins, null]) {
      await page.keyboard.press("Control+o");
      by.push(await settled(`b.origin === ${JSON.stringify(o?.value ?? null)}`));
      await still(`Ctrl+O → ${by[by.length - 1].text}`);
    }
    check(by.every((b, i) => (origins[i] ? b.text === `Filter: Library: ${origins[i].value}` && b.total === origins[i].count : b.text === "Filter")) && by.every(fits),
      "Ctrl+O cycles the libraries the songs came from", by.map((b) => [b.text, b.total]));
  }
  // All three at once: the control names them, on one line; the list is their intersection.
  await page.keyboard.press("Control+d");
  if (keywords.length) await page.keyboard.press("Control+t");
  if (origins.length >= 2) await page.keyboard.press("Control+o");
  const q3 = `duet=true${keywords.length ? `&keyword=${encodeURIComponent(keywords[0].value)}` : ""}${origins.length >= 2 ? `&origin=${encodeURIComponent(origins[0].value)}` : ""}`;
  const want3 = await total(q3);
  const three = await settled(`b.duet === true && b.total === ${want3}`);
  check(three.active && fits(three) && three.total === want3 && three.text.startsWith("Filter: Duets"), "three filters: one line in the control, the bar fits, the list is their intersection", { three, want3 });
  await still(`three filters (${three.text})`);
  await shot(page, "02g-filters-three");
  // Duets only for random picks (Esc clears every filter, then Ctrl+D).
  await page.keyboard.press("Escape");
  await settled("b.duet === null && b.keyword === null && b.origin === null");
  await still("Esc (every filter off)");
  check(shifts.length === 0, "choosing, combining and clearing filters moves nothing in the toolbar, nor the list's top", shifts);
  await page.keyboard.press("Control+d");
  await settled("b.duet === true");
  await sleep(600);
  const picks: boolean[] = [];
  for (let k = 0; k < 3; k++) {
    await page.keyboard.press("Control+r");
    await sleep(1100);
    picks.push((await page.evaluate(`${SEL}.focused()?.duet`)) as boolean);
  }
  check(picks.every(Boolean), "random picks stay inside the filter", picks);
  // The panel: Ctrl+F opens it under the control; rows; ←→ change live; Esc closes.
  await page.keyboard.press("Control+f");
  const panel = `(() => { const p = document.querySelector('.filter-panel'); const r = p?.getBoundingClientRect(); const b = document.querySelector('.tool.filter').getBoundingClientRect();
    const rows = [...document.querySelectorAll('.filter-row')]; return { shown: !!p && !p.hidden && r.width > 0, under: !!r && r.top >= b.bottom - 1 && Math.abs(r.left - b.left) < 2, inView: !!r && r.right <= innerWidth && r.bottom <= innerHeight,
    rows: rows.map(e => (e.querySelector('.filter-row-label')?.textContent ?? '') + '=' + (e.querySelector('.filter-value')?.textContent ?? e.textContent)), focused: rows.findIndex(e => e.classList.contains('focused')),
    clipped: rows.filter(e => e.scrollWidth > e.clientWidth + 1).length, hint: document.querySelector('.select-hints').textContent }; })()`;
  type Panel = { shown: boolean; under: boolean; inView: boolean; rows: string[]; focused: number; clipped: number; hint: string };
  const p0 = (await waitFor<Panel>(page, `(() => { const p = ${panel}; return p.shown ? p : null; })()`, 5_000)) ?? ((await page.evaluate(panel)) as Panel);
  const wantRows = ["Duets=Only duets", ...(keywords.length ? ["Tag=All"] : []), ...(origins.length >= 2 ? ["Library=Everyone's"] : []), "=Clear filters"];
  check(p0.shown && p0.under && p0.inView && JSON.stringify(p0.rows) === JSON.stringify(wantRows) && p0.focused === 0 && p0.clipped === 0 && /Esc Close/.test(p0.hint),
    "Ctrl+F opens the filter panel under the control: Duets, Tag, Library, Clear filters", { p0, wantRows });
  await shot(page, "02h-filter-panel");
  await page.keyboard.press("ArrowRight"); // Only duets → No duets
  const p1 = await settled("b.duet === false");
  check(p1.open && p1.total === solos && p1.text === "Filter: No duets", "→ in the panel changes the filter; the list behind it follows", p1);
  if (keywords.length) {
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    const p2 = await settled(`b.keyword === ${JSON.stringify(keywords[0].value)}`);
    check(p2.open && p2.text === `Filter: No duets · ${keywords[0].value}`, "↓ → sets the tag", p2);
  }
  for (let k = 0; k < 4; k++) await page.keyboard.press("ArrowDown"); // to Clear filters
  await page.keyboard.press("Enter");
  const p3 = await settled("b.duet === null");
  check(p3.open && !p3.active && p3.keyword === null && p3.total === duets + solos, "Clear filters clears every filter, the panel stays open", p3);
  for (let k = 0; k < 4; k++) await page.keyboard.press("ArrowUp"); // back to Duets
  await page.keyboard.press("Enter"); // All → Only duets
  await settled("b.duet === true");
  await page.keyboard.press("Escape");
  const p4 = await bar();
  check(!p4.open && p4.duet === true, "Esc closes the panel and keeps the filter", p4);
  // Esc on the list: the search first, then every filter at once.
  if (keywords.length) await page.keyboard.press("Control+t");
  if (origins.length >= 2) await page.keyboard.press("Control+o");
  await page.keyboard.type("o", { delay: 30 });
  await sleep(800);
  const st = `({ q: ${SEL}.query, f: ${SEL}.activeFilters().length, hint: document.querySelector('.select-hints')?.textContent ?? '' })`;
  type St = { q: string; f: number; hint: string };
  const steps: St[] = [(await page.evaluate(st)) as St];
  for (let k = 0; k < 2; k++) {
    await page.keyboard.press("Escape");
    await sleep(500);
    steps.push((await page.evaluate(st)) as St);
  }
  const nf = 1 + (keywords.length ? 1 : 0) + (origins.length >= 2 ? 1 : 0);
  check(steps[0].q === "o" && steps[0].f === nf && steps[1].q === "" && steps[1].f === nf && /Esc All songs/.test(steps[1].hint) && steps[2].f === 0,
    "Esc clears the search, then every filter in one step", steps);
  await waitOrFail(page, `${countText} === ${JSON.stringify(fullCount)}`, "the full song count", 10_000);
}

/**
 * The toolbar at several window sizes (see the header): idle, one filter, three long ones
 * with a long count and the update note, and the panel. Screenshots of each; restores the
 * window size and the real filter state.
 */
async function toolbarSizes(appHandle: ElectronApplication, page: Page, restore: string): Promise<void> {
  const bar = async () => (await page.evaluate(BAR)) as Bar;
  const setSize = async (w: number, hgt: number) => {
    await appHandle.evaluate(({ BrowserWindow }, [w, hgt]) => BrowserWindow.getAllWindows()[0].setContentSize(w, hgt), [w, hgt] as const);
    await waitFor(page, `innerWidth === ${w} && innerHeight === ${hgt}`, 5_000);
    await sleep(600);
  };
  const LONG_ORIGIN = "Maximiliane-Theresa von Hohenberg-Lichtenstein";
  const LONG_TAG = "Campfire Singalongs for Long Winter Evenings";
  for (const [w, hgt] of [[1024, 640], [1280, 720], [1366, 768], [1920, 1080]] as const) {
    await setSize(w, hgt);
    const states: [string, string][] = [
      ["idle", `${SEL}.setUpdate(null)`],
      ["one", `${SEL}.duet = true; ${SEL}.renderToolbar()`],
      ["long", `${SEL}.origins = [{ value: ${JSON.stringify(LONG_ORIGIN)}, count: 1 }, { value: 'Rosa', count: 1 }]; ${SEL}.origin = ${JSON.stringify(LONG_ORIGIN)};
        ${SEL}.keyword = ${JSON.stringify(LONG_TAG)}; ${SEL}.duet = false; ${SEL}.setUpdate({ state: 'ready', latest: '10.12.3' }); ${SEL}.renderToolbar();
        ${SEL}.updateCount = () => {}; document.querySelector('.song-count').textContent = '99999 songs'`],
    ];
    let base: Layout | null = null;
    for (const [name, js] of states) {
      await page.evaluate(js);
      await sleep(300);
      const b = await bar();
      const now = (await page.evaluate(LAYOUT)) as Layout;
      base ??= now;
      const count = (await page.evaluate("(() => { const c = document.querySelector('.song-count'); return c.scrollWidth <= c.clientWidth + 1; })()")) as boolean;
      check(moved(base, now) === "" && count, `${w}×${hgt} ${name}: nothing in the toolbar moved or changed size since idle (nor the list's top); the count is whole`,
        { moved: moved(base, now), countWhole: count });
      const foot = (await page.evaluate(`(() => { const h = document.querySelector('.select-hints').getBoundingClientRect(); const u = document.querySelector('.update-note'); const r = u.getBoundingClientRect();
        return { overlap: !u.hidden && h.right > r.left + 0.5 && h.bottom > r.top, out: !u.hidden && r.right > innerWidth + 0.5 }; })()`)) as { overlap: boolean; out: boolean };
      check(fits(b) && !foot.overlap && !foot.out && (name === "long" || !b.labelCut),
        `${w}×${hgt} ${name}: toolbar children never overlap or leave the bar, labels whole (only long filter names cut), the footer fits`, { b, foot });
      await shot(page, `02t-toolbar-${w}x${hgt}-${name}`);
      if (name === "long") {
        await page.keyboard.press("Control+f");
        await sleep(300);
        const pv = (await page.evaluate(`(() => { const p = document.querySelector('.filter-panel').getBoundingClientRect(); const rows = [...document.querySelectorAll('.filter-row')];
          return { inView: p.right <= innerWidth && p.bottom <= innerHeight && p.left >= 0, clipped: rows.filter(e => e.scrollWidth > e.clientWidth + 1).length,
          values: [...document.querySelectorAll('.filter-value')].map(v => v.scrollWidth > v.clientWidth ? 'cut' : 'whole') }; })()`)) as { inView: boolean; clipped: number };
        check(pv.inView && pv.clipped === 0, `${w}×${hgt}: the panel stays in the window, long choices are cut with an ellipsis`, pv);
        await shot(page, `02t-toolbar-${w}x${hgt}-panel`);
        await page.keyboard.press("Escape");
      }
    }
    // Back to the real state.
    await page.evaluate(`delete ${SEL}.updateCount; ${SEL}.setUpdate(null); ${SEL}.origin = null; ${SEL}.keyword = null; ${SEL}.duet = null; ${SEL}.origins = []; ${SEL}.keywords = []; ${SEL}.loadFilters(); ${SEL}.reload(); ${SEL}.renderToolbar()`);
    await sleep(800);
  }
  const [rw, rh] = restore.split("x").map(Number);
  await setSize(rw, rh);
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
  // Typing from the toolbar (here: from Random) fills the search field, which keeps the
  // focus: the matches are listed, nothing is selected or previewed until ↓.
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type(SEARCH, { delay: 30 });
  await sleep(1200);
  const typedSt = `({ q: ${sel}.query, zone: ${sel}.zone, i: ${sel}.focusIndex, search: !!document.querySelector('.select-bar .tool.search.focused'), preview: ${sel}.preview.playingId,
    hint: document.querySelector('.select-hints')?.textContent ?? '' })`;
  const typed = (await page.evaluate(typedSt)) as { q: string; zone: string; i: number; search: boolean; preview: string | null; hint: string };
  check(typed.q === SEARCH && typed.zone === "toolbar" && typed.search && typed.i === -1 && typed.preview === null && /Esc Clear search/.test(typed.hint) && /↓ Browse/.test(typed.hint),
    "typing in the toolbar searches in the search field: nothing selected, nothing previews", typed);
  // ↓ goes onto the first match (previewing); Esc clears the search in the list as before.
  await page.keyboard.press("ArrowDown");
  const into = await waitFor<{ i: number; zone: string }>(page, `(() => { const s = ${sel}; return s.zone === 'grid' && s.focusIndex === 0 && s.preview.playingId === s.list.get(0)?.id ? { i: s.focusIndex, zone: s.zone } : null; })()`, 5000);
  check(!!into, "↓ from the search field selects the first match, which previews", into ?? (await page.evaluate(typedSt)));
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
  check(four.cards === 4 && new Set(four.signs).size === 4, "↑ adds players, each with a different title", four);
  await shot(page, "12-preview-results-4p");
  for (let k = 0; k < 6; k++) await page.keyboard.press("ArrowUp");
  await sleep(1500);
  const nine = (await page.evaluate(info)) as Info;
  check(nine.cards === 9 && nine.board === 9, "and up to 9", nine);
  const fits = await page.evaluate("(() => { const r = document.querySelector('.results-board').getBoundingClientRect(); return r.bottom <= innerHeight; })()");
  check(!!fits, "nine cards and the board fit the window");
  await shot(page, "12b-preview-results-9p");
  for (let k = 0; k < 5; k++) await page.keyboard.press("ArrowDown");
  await sleep(1500);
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
/** Exactly this mic is a player, and sings every song (nobody is asked before one). */
async function onlySinger(page: Page, key: string): Promise<void> {
  await page.evaluate(`(() => { const s = window.ugSettings; const key = ${JSON.stringify(key)};
    for (const [k, m] of Object.entries(s.value.mics)) if (m.player && k !== key) s.setPlayer(k, m.label, false);
    s.setPlayer(key, window.ugMics().info(key)?.label ?? key, true);
    s.setAlways(key, s.mic(key).label, true); })()`);
}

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
  await onlySinger(page, key!);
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
  const row = f.closest('.mic-row, .mic-showall') ?? f; const lr = list.getBoundingClientRect(); const rr = row.getBoundingClientRect();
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
  // No players: nothing keeps a hidden input in the list.
  await page.evaluate("for (const [k, m] of Object.entries(window.ugSettings.value.mics)) window.ugSettings.setPlayer(k, m.label, false)");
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
  check(l0.scrollable === l0.scrollbar > 0 && !l0.overlap, "collapsed: a scrollbar only if the list needs one; nothing overlaps it", l0);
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
  check(l2.scrollable && l2.scrollbar > 0 && !l2.overlap, "the list scrolls with a visible (glass) scrollbar; nothing overlaps it", l2);
  for (let k = 0; k < 60; k++) await page.keyboard.press("ArrowDown");
  await sleep(1000);
  const v2 = (await page.evaluate(MIC_ROW_VISIBLE)) as RowVisible;
  check(v2.ok && v2.last, "expanded: ↓ to the end shows the last input row completely", v2);
  await shot(page, "03i-mics-long-list");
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

const CORNER = `(() => { const s = window.ugApp.current.song; const c = document.querySelector('.title-corner'); const a = s.display_artist || s.artist;
  return { text: c?.textContent ?? null, want: (s.display_title || s.title) + (a ? ' – ' + a : '') + s.tags.map((t) => ' · ' + t.text).join(''),
    fits: !!c && c.getBoundingClientRect().right <= innerWidth && c.getBoundingClientRect().height < parseFloat(getComputedStyle(c).fontSize) * 2.5 }; })()`;
type Corner = { text: string | null; want: string; fits: boolean };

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

    // First start: every input is inactive, so the game opens on the microphones.
    await waitOrFail(page, `${screenName} === 'mics'`, "the microphones at the first start", 20_000);
    const firstMic = await waitFor<string>(page, "window.ugMics().list().find((m) => m.connected && m.kind === 'local')?.key", 15_000);
    check((await page.evaluate("window.ugMics().players().length")) === 0, "first start: opens Microphones & players, no input is active", firstMic);
    await shot(page, "00-first-start-mics");
    await page.keyboard.press("Escape");
    await waitOrFail(page, `${screenName} === 'select'`, "song select after the microphones", 5000);
    await onlySinger(page, firstMic!);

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
    // At start the search field has the focus: no song selected, nothing previewing (no
    // audio or video playing), the detail panel says how to find a song.
    const START = `(() => { const s = window.ugApp.select; return { zone: s.zone, i: s.focusIndex, searchFocused: !!document.querySelector('.select-bar .tool.search.focused'),
      tiles: document.querySelectorAll('.tile.focused').length, previewId: s.preview.playingId, previewPos: s.preview.position, started: s.preview.started,
      playing: [...document.querySelectorAll('audio, video')].filter((m) => !m.paused).length, detail: document.querySelector('.detail')?.textContent ?? '',
      hint: document.querySelector('.select-hints')?.textContent ?? '' }; })()`;
    type Start = { zone: string; i: number; searchFocused: boolean; tiles: number; previewId: string | null; previewPos: number | null; started: number; playing: number; detail: string; hint: string };
    await sleep(1000); // a preview would have started by now
    const start = (await page.evaluate(START)) as Start;
    check(start.zone === "toolbar" && start.i === -1 && start.searchFocused && start.tiles === 0 && start.previewId === null && start.previewPos === null && start.started === 0 && start.playing === 0,
      "at start the search field is focused, no song is selected, nothing previews", start);
    check(/Type to search, or press ↓ to browse/.test(start.detail) && /A–Z Search/.test(start.hint) && /↓ Browse/.test(start.hint), "the detail panel and the key hints say how to find a song", start);
    await shot(page, "01-song-select");
    // ↓ goes into the list onto the first song, which previews.
    await page.keyboard.press("ArrowDown");
    const preview = await waitFor<string>(page, "window.ugApp.select.preview.playingId", 5000);
    const down = (await page.evaluate(START)) as Start;
    const firstId = (await page.evaluate("window.ugApp.select.list.get(0)?.id")) as string;
    check(down.zone === "grid" && down.i === 0 && !down.searchFocused && down.tiles === 1 && preview === firstId, "↓ selects the first song and its preview starts", { down, preview, firstId });
    await shot(page, "01a-song-select-first");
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
    // A restart starts on the search field again: nothing to preview until ↓.
    check(((await page.evaluate(START)) as Start).searchFocused, "after a restart the search field is focused again");
    await randomFromSearch(page, START);
    await page.keyboard.press("Control+m");
    await sleep(1200);
    const quiet = (await page.evaluate(START)) as Start;
    check(quiet.previewId === null && quiet.playing === 0 && !(await page.evaluate("window.ugSettings.value.previewMuted")), "Ctrl+M unmutes; with the search field focused nothing plays yet", quiet);
    await page.keyboard.press("ArrowDown");
    const unmuted = await waitFor<string>(page, "window.ugApp.select.preview.playingId", 5000);
    check(!!unmuted, "Ctrl+M again plays the preview (↓ to the first song)", unmuted);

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

    await songTags(page);
    await filters(page, count!);
    await toolbarSizes(appHandle, page, size);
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
      e.classList.contains('mics-section') ? 'section:' + e.querySelector('.mics-section-title').firstChild.textContent : e.classList.contains('mic-row') ? 'mic:' + (e.querySelector('.mic-kind')?.textContent === 'Phone' ? 'phone' : 'local') : e.className)`)) as string[];
    const iPhones = micOrder.indexOf("section:Phones");
    const iLocal = micOrder.findIndex((x) => x.startsWith("section:Inputs"));
    const firstLocal = micOrder.indexOf("mic:local");
    check(iPhones >= 0 && iPhones < iLocal && iLocal < firstLocal && !micOrder.slice(iLocal).includes("mic:phone"), "mic setup lists phones first, in their own section", micOrder);
    await shot(page, "03b-mic-setup-sections");

    // Keyboard-only walk through the mic setup: every control reachable with ↑↓, operable
    // with ←→ / typing, focus always visible, no wrapping.
    const focusInfo = `(() => { const els = [...document.querySelectorAll('.mics .focused')]; const f = els[0]; if (!f) return { n: 0 };
      const r = f.getBoundingClientRect();
      return { n: els.length, cls: f.className.split(' ')[0], label: (f.querySelector('.mic-field-label')?.textContent ?? f.querySelector('strong')?.textContent ?? '').trim(),
        key: window.ugApp.current.focusKey, visible: r.top >= 0 && r.bottom <= innerHeight && r.width > 0, hint: document.querySelector('.mics .key-hint')?.textContent }; })()`;
    type Focus = { n: number; cls: string; label: string; key: string | null; visible: boolean; hint: string };
    type Mic = { player: boolean; place: number | null; name: string; difficulty: string; offsetMs: number };
    const mic = (key: string) => page.evaluate(`window.ugSettings.mic(${JSON.stringify(key)})`) as Promise<Mic>;
    const step = async (keys: string[], expect: (f: Focus) => boolean, what: string, shotName?: string) => {
      for (const k of keys) await page.keyboard.press(k);
      await sleep(250);
      const f = (await page.evaluate(focusInfo)) as Focus;
      check(f.n === 1 && f.visible && expect(f), `mic setup by keyboard: ${what}`, f);
      if (shotName) await shot(page, shotName);
      return f;
    };
    const keyOf = (f: Focus) => (JSON.parse(f.key!) as { key: string }).key;
    await step([], (f) => f.cls === "mic-action" && /Start calibration/.test(f.hint), "starts on Calibrate latency", "03d-mics-nav-calibrate");
    const order = (await page.evaluate("[...document.querySelector('.mics-table').children].map((e) => e.className.split(' ')[0])")) as string[];
    check(order.join() === "mic-action,mics-list-wrap", "Calibrate latency stands above the table", order);
    const gap = (await page.evaluate(`(() => { const head = document.querySelector('.mics-columns'); const row = head?.nextElementSibling;
      const u = parseFloat(getComputedStyle(document.documentElement).fontSize); const x = (e) => { const r = e.getBoundingClientRect(); return (r.left + r.right) / 2; };
      return head && { row: row.className, rem: (row.getBoundingClientRect().top - head.getBoundingClientRect().bottom) / u, off: Math.abs(x(head.querySelector('.player')) - x(row.querySelector('.player'))) / u }; })()`)) as { row: string; rem: number; off: number };
    check(/mic-row/.test(gap.row) && gap.rem < 1 && gap.off < 0.3, "the table's head stands right above the first row, its columns in line", gap);
    const f0 = await step(["ArrowDown"], (f) => f.label === "Active" && /Active on \/ off/.test(f.hint), "↓ goes to the first mic's Active switch");
    const m0 = keyOf(f0);
    check((await mic(m0)).player, "players' inputs come first in the list", m0);
    await step(["Tab"], (f) => f.label === "Name" && keyOf(f) === m0 && /Type the name/.test(f.hint) && /Tab/.test(f.hint), "Tab goes to its name", "03e-mics-nav-name");
    for (let k = 0; k < 10; k++) await page.keyboard.press("Backspace");
    await page.keyboard.type("Ann", { delay: 20 });
    await step(["ArrowRight"], (f) => f.label === "Name", "→ on a name does nothing (no value to change)");
    check((await mic(m0)).name === "Ann", "typing edits the player's name", (await mic(m0)).name);
    await step(["Enter"], (f) => f.label === "Gecko" && keyOf(f) === m0, "Enter finishes the name: on to the gecko");
    await page.keyboard.press("Enter");
    await waitOrFail(page, "/Ann.s gecko/.test(document.querySelector('.geckos h1')?.textContent)", "the player's gecko");
    await page.keyboard.press("ArrowRight");
    const chosen = (await mic(m0)).gecko;
    check(!!chosen, "→ changes its colour, saved with the player", chosen);
    await page.keyboard.press("Escape");
    await sleep(500);
    await step([], (f) => f.label === "Gecko" && keyOf(f) === m0, "Esc goes back to the same field");
    await step(["Tab"], (f) => f.label === "Difficulty" && keyOf(f) === m0, "Tab goes on to the difficulty");
    await step(["ArrowLeft"], (f) => f.label === "Difficulty", "← changes the difficulty");
    check((await mic(m0)).difficulty === "easy", "← on Difficulty: Medium -> Easy", (await mic(m0)).difficulty);
    checkDenied(
      await soundsOf(page, async () => {
        await page.keyboard.press("ArrowLeft");
        await sleep(250);
      }),
      "← on Difficulty at Easy",
    );
    const helpText = (await page.evaluate("document.querySelector('.mics-help-card')?.textContent")) as string;
    check(/Up to 2 semitones off still counts/.test(helpText), "the help says what the difficulty means", helpText);
    await step(["Shift+Tab", "Shift+Tab", "Shift+Tab"], (f) => f.label === "Active" && keyOf(f) === m0, "Shift+Tab goes back field by field");
    await step(["Tab", "Tab", "Tab", "Tab", "Tab"], (f) => f.label === "Latency" && keyOf(f) === m0, "Tab goes on to the latency");
    await step(["ArrowRight"], (f) => f.label === "Latency", "→ on Latency changes it", "03g-mics-nav-latency");
    check((await mic(m0)).offsetMs === 25, "→ adds 25 ms latency to the focused mic", (await mic(m0)).offsetMs);
    await step(["Shift+ArrowLeft"], (f) => f.label === "Latency", "Shift+← on Latency");
    check((await mic(m0)).offsetMs === 20, "with Shift in steps of 5 ms", (await mic(m0)).offsetMs);
    checkDenied(
      await soundsOf(page, async () => {
        await page.keyboard.press("Enter");
        await sleep(250);
      }),
      "Enter on Latency (it does not start the calibration)",
    );
    await step(["Tab"], (f) => f.label === "Channel", "Tab goes on to the input's channel, in the same line");
    const dev = (JSON.parse((await page.evaluate("window.ugApp.current.focusKey")) as string) as { device: string }).device;
    await step(["ArrowRight"], (f) => f.label === "Channel", "→ on Channel: Right");
    const right = m0.replace(/#L$/, "#R");
    check(
      (await page.evaluate(`window.ugSettings.value.micChannels[${JSON.stringify(dev)}]`)) === "R" && (await mic(right)).player && (await mic(right)).name === "Ann" && !(await mic(m0)).player,
      "the input's channel is now Right, and its player moved along",
    );
    await step(["ArrowLeft"], (f) => f.label === "Channel", "← back to Left");
    check((await mic(m0)).player && (await mic(m0)).name === "Ann" && !(await mic(right)).player, "the player is back on the left channel");
    // Through Right to Both: the channel that appears is a player of its own once switched on.
    await step(["ArrowRight", "ArrowRight"], (f) => f.label === "Channel", "→ → to Both");
    await page.evaluate(`window.ugSettings.setPlayer(${JSON.stringify(m0)}, 'x', true)`);
    const both = [await mic(m0), await mic(right)];
    check(both.every((m) => m.player) && both[1].name === "Ann" && /^Player \d$/.test(both[0].name), "Both: the second player has a name of its own", both.map((m) => m.name));
    await page.evaluate(`window.ugSettings.setPlayer(${JSON.stringify(m0)}, 'x', false)`);
    await step(["ArrowLeft", "ArrowLeft"], (f) => f.label === "Channel", "← ← back to Left");
    await step(Array(6).fill("Shift+Tab"), (f) => f.label === "Active" && keyOf(f) === m0, "Shift+Tab back to the switch");
    const f1 = await step(["ArrowDown"], (f) => f.label === "Active" && keyOf(f) !== m0, "↓ goes to the next mic's switch");
    const m1 = keyOf(f1);
    check(!(await mic(m1)).player, "an input is inactive until it is switched on", m1);
    await step(["Space"], (f) => f.label === "Active" && keyOf(f) === m1, "Space switches it on (it stays focused)");
    check((await mic(m1)).player && (await mic(m1)).name === "Player 1", "the new player has a name", await mic(m1));
    checkDenied(
      await soundsOf(page, async () => {
        await page.keyboard.press("ArrowRight");
        await sleep(250);
      }),
      "→ on a switch that is on",
    );
    await step(["Tab", "Tab", "Tab", "Tab"], (f) => f.label === "Always sings" && keyOf(f) === m1, "Tab to Always sings");
    await step(["Enter"], (f) => f.label === "Always sings", "Enter switches it on");
    check((await mic(m0)).place === 0 && (await mic(m1)).place === 1, "it sings every song in the next free place", [(await mic(m0)).place, (await mic(m1)).place]);
    await shot(page, "03f-mics-always-sings");
    await page.click(`.mic-line[data-mic=${JSON.stringify(m1)}] .toggle.always`);
    check((await mic(m1)).place === null && (await mic(m1)).player, "one click switches it off again");
    const last = await step(Array(20).fill("ArrowDown"), (f) => f.cls === "mic-value" || f.cls === "mic-showall", "↓ to the last input (scrolled into view)", "03h-mics-nav-last");
    await sleep(800);
    const lastVis = (await page.evaluate(MIC_ROW_VISIBLE)) as RowVisible;
    check(lastVis.ok && lastVis.last, "the last input row is completely visible (list at its end, clear of the fade)", lastVis);
    await step(["ArrowDown"], (f) => f.key === last.key, "↓ on the last input stays there (no wrap)");
    await step(Array(30).fill("ArrowUp"), (f) => f.cls === "mic-action", "↑ all the way back to Calibrate (no wrap)");
    await step(["ArrowUp"], (f) => f.cls === "mic-action", "↑ on Calibrate stays there");
    await onlySinger(page, m0);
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
    const corner = (await page.evaluate(CORNER)) as Corner;
    check(corner.text === corner.want && corner.fits, "the corner label is one plain line: Title – Artist · tags", corner);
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
      await page.evaluate("fetch('/api/v1/settings').then(r => r.json()).then(s => fetch('/api/v1/settings', {method: 'PUT', body: JSON.stringify({...s, avOffsetMs: 0})}))");
      await page.evaluate("location.reload()").catch(() => {});
      await sleep(1000);
      await waitFor<string>(page, `(${countText} || '').match(/songs?$/) && ${countText}`, 30_000);
      await setSingers(page, Array.from({ length: players }, (_, i) => [`Player ${i + 1}`, null, "medium"] as const));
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
      if (song === DUET) {
        const corner = await waitFor<Corner>(page, `(() => { const c = ${CORNER}; return c.text ? c : null; })()`, 6_000);
        check(!!corner && corner.text === corner.want && /· Duet$/.test(corner.text ?? "") && corner.fits, "duet: the corner label ends in \"· Duet\"", corner);
      }
      await shot(page, `11-sing-${players}-players`);
      await page.keyboard.press("Escape");
      await page.keyboard.press("ArrowDown");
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
