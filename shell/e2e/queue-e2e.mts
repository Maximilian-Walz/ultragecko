/**
 * End-to-end test of the party song queue with real pieces: the real server and library,
 * the real game UI in Electron (window shown, unfocused) and two headless Chromium
 * "phones" on the phone page (https, self-signed certificate) at a phone-sized viewport.
 *
 *   node e2e/queue-e2e.mts [--library /path/to/Songs] [--shots DIR]
 *
 * Needs the built server, UI, phone page and shell (see CONTRIBUTING.md). Default library: the
 * generated demo library (testdata/generated/demo-library, generated if missing); another
 * library is only read. Settings and the queue are written to a temporary data dir. Song
 * choices are searched by name (defaults: demo songs, or the developer's library for any
 * other): --song-a, --song-b1, --song-b2, --song-b3.
 *
 * Checks: phones search (infinite scroll), add (name asked once), see the shared queue
 * live; ownership (no controls on others' entries, the API refuses), the per-guest cap,
 * reordering among one's own entries; the microphone keeps streaming while its phone is on
 * the Songs tab; the game shows the queue card, the host reorders/removes/adds; Ctrl+N
 * starts the next song, which becomes "now playing" (phones show it, with the lane and
 * score of an assigned phone mic); the results screen offers the next song with a
 * countdown any key cancels, auto-advance starts it; quitting a song removes it; a game UI
 * reload mid-song puts the song back in front; the queue survives (queue.json). The Songs
 * tab's Filter button opens a sheet (duets, tag, whose library) that filters the list;
 * songs the host added show no name. Song tags (the demo library's duet "Slow Blink [DUET]"
 * shows as "Slow Blink" with a Duet chip) show in the phone's search rows and queue and in the
 * game's queue list, exactly the server's tags; untagged songs show none.
 */
import { _electron as electron, chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { automate, check, closeApp, failureCount, findChromium, gameWindow, library, opt, ROOT, seedPlayer, SHELL_DIR, sleep, waitFor, waitOrFail } from "./lib.mts";

const require = createRequire(import.meta.url);

const lib = library();
const shots = path.resolve(opt("shots", path.join(ROOT, "testdata/generated/queue-e2e-shots"))!);
// Defaults: demo songs (scripts/gen-demo-library.py), else the developer's library.
const SONG_A = opt("song-a", lib.demo ? "basking lamp" : "dancing queen")!;
const SONG_B1 = opt("song-b1", lib.demo ? "cricket season" : "waterloo")!;
const SONG_B2 = opt("song-b2", lib.demo ? "moss disco" : "highway to hell")!;
const SONG_B3 = opt("song-b3", lib.demo ? "lizard lounge" : "skyfall")!;
mkdirSync(shots, { recursive: true });

function info(s: string): void {
  console.log(`      ${s}`);
}

async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(shots, `${name}.png`);
  await page.screenshot({ path: file });
  info(`screenshot ${file}`);
}

interface QView {
  revision: number;
  config: { enabled: boolean; auto_advance: boolean; max_per_guest: number };
  now_playing: { entry_id: number | null; song: { id: string; title: string }; added_by: string | null; lanes: { name: string; score: number | null; mine: boolean }[] } | null;
  entries: { id: number; song: { id: string; title: string }; added_by: string; mine: boolean }[];
}

const titles = (v: QView | null) => (v?.entries ?? []).map((e) => e.song.title);

/** One phone: its own browser context (own local storage, so its own device id). */
class Phone {
  readonly name: string;
  readonly ctx: BrowserContext;
  readonly page: Page;
  constructor(name: string, ctx: BrowserContext, page: Page) {
    this.name = name;
    this.ctx = ctx;
    this.page = page;
  }

  static async open(browser: Browser, name: string, url: string): Promise<Phone> {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await automate(ctx);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => check(false, `[${name} exception] ${e.message}`));
    await page.goto(url);
    return new Phone(name, ctx, page);
  }

  tab(t: "mic" | "songs" | "queue"): Promise<void> {
    return this.page.click(`.tabbar a[data-tab="${t}"]`);
  }

  view(): Promise<QView | null> {
    return this.page.evaluate("window.ugGuest.store.view") as Promise<QView | null>;
  }

  deviceId(): Promise<string> {
    return this.page.evaluate("localStorage.getItem('ultragecko.deviceId')") as Promise<string>;
  }

  async search(q: string): Promise<void> {
    await this.tab("songs");
    await this.page.fill("#search", q);
    // Debounce + fetch: wait for the count line to reflect the search.
    await this.page.waitForFunction((q) => document.getElementById("songs-count")!.textContent!.includes(q), q, { timeout: 5000 });
  }

  /** Searches, opens the first result and taps "Add to queue" (answering the name prompt if asked). */
  async add(q: string): Promise<string> {
    await this.search(q);
    const title = (await this.page.locator("li.song .song-title").first().textContent())!;
    await this.page.locator("li.song button.song-hit").first().click();
    await this.page.click("button.add");
    if (await this.page.locator("#guest-name").isVisible().catch(() => false)) {
      await this.page.fill("#guest-name", this.name);
      await this.page.click(".name-form button[type=submit]");
    }
    await this.page.waitForFunction((t) => window.ugGuest.store.view?.entries.some((e) => e.song.title === t && e.mine), title, { timeout: 5000 });
    return title;
  }
}

declare global {
  interface Window {
    ugGuest: { store: { view: QView | null } };
  }
}

type Tag = { kind: string; text: string };
const tagLine = (tags: Tag[]) => tags.map((t) => t.text).join("|");

/**
 * Song tags: the chips on the phone's search rows (exactly the song's tags), in the phone's
 * queue and in the game's queue list. Leaves the queue as it found it.
 */
async function songTags(game: Page, phone: Phone): Promise<void> {
  type S = { id: string; title: string; display_title: string; artist: string; duet: boolean; tags: Tag[] };
  const all = (await game.evaluate("fetch('/api/v1/songs?limit=500').then(r => r.json()).then(j => j.items)")) as S[];
  const tagged = all.filter((s) => s.tags.length);
  if (tagged.length === 0) {
    info("no song has tags: tag chips not checked");
    return;
  }
  const pickSong = tagged.find((s) => s.display_title === "Slow Blink" && s.duet) ?? tagged[0];
  const q = pickSong.display_title.toLowerCase();
  await phone.search(q);
  const rows = (await phone.page.evaluate(`[...document.querySelectorAll('li.song')].map(li => ({ id: li.dataset.id, title: li.querySelector('.song-title')?.textContent ?? '',
    tags: [...li.querySelectorAll('.tag')].map(t => t.textContent).join('|'), clip: (() => { const t = li.querySelector('.tags'); return t ? t.scrollWidth - t.clientWidth : 0; })() }))`)) as { id: string; title: string; tags: string; clip: number }[];
  const byId = new Map(all.map((s) => [s.id, s]));
  const bad = rows.filter((r) => {
    const s = byId.get(r.id);
    return !s || tagLine(s.tags) !== r.tags || r.title !== s.display_title || r.clip > 0;
  });
  check(rows.some((r) => r.id === pickSong.id) && bad.length === 0, "phone search: each row shows its song's tags (none on untagged songs) and the shown title", { rows, bad });
  await shot(phone.page, "phone-11-song-tags");

  // Queue it; its tags on the phone's queue and in the game's queue list.
  await phone.page.locator(`li.song[data-id="${pickSong.id}"] button.song-hit`).click();
  await phone.page.click("button.add");
  await phone.page.waitForFunction((id) => window.ugGuest.store.view?.entries.some((e) => e.song.id === id), pickSong.id, { timeout: 5000 });
  const entry = (await phone.view())!.entries.find((e) => e.song.id === pickSong.id)!;
  await phone.tab("queue");
  const chips = await waitFor<string>(phone.page, `(() => { const li = document.querySelector('#queue li.entry[data-id="${entry.id}"]'); return li ? [...li.querySelectorAll('.tag')].map(t => t.textContent).join('|') : null; })()`, 5000);
  check(chips === tagLine(pickSong.tags), "phone queue: the entry carries the song's tags", { chips, tags: pickSong.tags });
  await waitOrFail(game, `window.ugQueue.view.entries.some(e => e.song.id === ${JSON.stringify(pickSong.id)})`, "the game to see the tagged entry", 5000);
  await game.keyboard.press("Control+L");
  await waitOrFail(game, "!document.querySelector('.queue-manager').hidden", "the queue manager", 3000);
  const metas = (await game.evaluate(`[...document.querySelectorAll('.queue-manager .queue-row')].map(r => ({ title: r.querySelector('.queue-row-title')?.textContent ?? '',
    tags: [...r.querySelectorAll('.queue-tags .tag')].map(t => t.textContent).join('|') }))`)) as { title: string; tags: string }[];
  const row = metas.find((m) => m.tags === tagLine(pickSong.tags));
  check(!!row && metas.filter((m) => m.tags).length >= 1, "game queue list: the tagged entry shows its tags", metas);
  await shot(game, "game-3-queue-tags");
  await game.keyboard.press("Escape");
  const del = await phone.page.evaluate(`fetch('/guest/v1/queue/${entry.id}', { method: 'DELETE', headers: { 'X-Device-Id': localStorage.getItem('ultragecko.deviceId') } }).then(r => r.status)`);
  check(del >= 200 && del < 300, "the tagged entry is removed again", del);
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ug-queue-e2e-"));
  seedPlayer(dataDir);
  const audioDir = path.join(ROOT, "testdata/generated/mic-e2e");
  if (!existsSync(path.join(audioDir, "sine-a4.wav"))) execFileSync(path.join(ROOT, "scripts/gen-test-audio.sh"), [audioDir], { stdio: "inherit" });
  const app = await electron.launch({
    executablePath: require("electron") as unknown as string,
    args: [SHELL_DIR, "--automation", "--library", lib.dir, "--data-dir", dataDir, "--inactive", "--window-size=1280x720", "--use-fake-device-for-media-stream"],
    cwd: SHELL_DIR,
    timeout: 60_000,
  });
  let browser: Browser | null = null;
  try {
    const game = await gameWindow(app);
    game.on("pageerror", (e) => check(false, `[game exception] ${e.message}`));
    game.on("console", (m) => {
      if (m.type() === "error") info(`[game console] ${m.text()}`);
    });
    const ready = await waitFor<boolean>(game, "!!window.ugQueue?.view && document.querySelector('.song-count')?.textContent?.includes('song')", 60_000);
    check(!!ready, "game UI loads with the queue module");
    const gq = () => game.evaluate("window.ugQueue.view") as Promise<QView>;
    const httpBase = new URL(game.url()).origin;
    const phoneUrl = await waitOrFail<string>(game, "window.ugMics().phones.phoneUrl", "the phone URL", 10_000);
    info(`game ${httpBase}, phone page ${phoneUrl}`);

    browser = await chromium.launch({
      executablePath: findChromium(),
      headless: true,
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${path.join(audioDir, "sine-a4.wav")}`,
        "--ignore-certificate-errors",
      ],
    });

    // --- Anna: microphone first, then songs ------------------------------------------------
    const anna = await Phone.open(browser, "Anna", phoneUrl);
    await anna.page.waitForTimeout(500);
    await shot(anna.page, "phone-1-mic-setup");
    await anna.page.fill("#name", "Anna");
    await anna.page.click("#start");
    const annaKey = await waitFor<string>(game, "window.ugMics().list().find(m => m.kind === 'phone' && m.connected && m.label === 'Anna')?.key", 15_000);
    check(!!annaKey, "Anna's phone connects as a microphone", annaKey);
    await anna.page.waitForTimeout(1500);
    await shot(anna.page, "phone-2-mic-live");

    // The microphone keeps streaming while Anna browses songs: count the frames the game
    // receives from her phone on another tab.
    await game.evaluate(`(() => {
      const hub = window.ugMics().phones;
      window.__frames = 0;
      const orig = hub.emit;
      hub.emit = (key, frames) => { if (key === ${JSON.stringify(annaKey)}) window.__frames += frames.length; orig(key, frames); };
    })()`);
    await anna.tab("songs");
    await anna.page.waitForSelector("li.song", { timeout: 10_000 });
    const firstPage = await anna.page.locator("li.song").count();
    // Infinite scroll: scrolling to the end loads more.
    await anna.page.evaluate("window.scrollTo(0, document.body.scrollHeight)");
    await anna.page.waitForFunction((n) => document.querySelectorAll("li.song").length > n, firstPage, { timeout: 5000 }).catch(() => {});
    const afterScroll = await anna.page.locator("li.song").count();
    check(afterScroll > firstPage, "Songs tab: infinite scroll loads the next page", { firstPage, afterScroll });
    await anna.page.evaluate("window.scrollTo(0, 0)");
    await sleep(400);
    await shot(anna.page, "phone-3-songs");

    {
    // The Filter button: a sheet with duets, tags (if any) and whose library (two or more
    // origins); every tap applies at once; the button names the active filters.
    const origins = (await anna.page.evaluate("fetch('/guest/v1/origins').then(r => r.json()).then(j => j.items)")) as { value: string; count: number }[];
    const keywords = (await anna.page.evaluate("fetch('/guest/v1/keywords').then(r => r.json()).then(j => j.items)")) as { value: string; count: number }[];
    const btn = "document.getElementById('filter')";
    check((await anna.page.evaluate(`${btn}.textContent`)) === "Filter", "Songs tab: one Filter button next to the search field");
    await anna.page.click("#filter");
    await sleep(300);
    const groups = (await anna.page.evaluate("[...document.querySelectorAll('.filter-sheet .filter-group')].map(g => g.querySelector('h3').textContent + ': ' + [...g.querySelectorAll('button')].map(b => b.textContent).join(', '))")) as string[];
    const wantGroups = [
      "Duets: All, Only duets, No duets",
      ...(keywords.length ? [`Tag: All, ${keywords.map((k) => k.value).join(", ")}`] : []),
      ...(origins.length >= 2 ? [`Library: Everyone's, ${origins.map((o) => o.value).join(", ")}`] : []),
    ];
    check(JSON.stringify(groups) === JSON.stringify(wantGroups), "the filter sheet: Duets, Tag, Library", { groups, wantGroups });
    await shot(anna.page, "phone-3d-filter-sheet");
    const duets = (await anna.page.evaluate("fetch('/guest/v1/songs?duet=true&limit=1').then(r => r.json()).then(j => j.total)")) as number;
    await anna.page.locator(".filter-sheet button.origin-chip", { hasText: "Only duets" }).click();
    let want = `${duets} ${duets === 1 ? "song" : "songs"} (Duets)`;
    if (keywords.length) {
      await anna.page.locator(".filter-sheet .filter-group").nth(1).locator("button.origin-chip", { hasText: keywords[keywords.length - 1].value }).click();
      const n = (await anna.page.evaluate(`fetch('/guest/v1/songs?duet=true&keyword=${encodeURIComponent(keywords[keywords.length - 1].value)}&limit=1').then(r => r.json()).then(j => j.total)`)) as number;
      want = `${n} ${n === 1 ? "song" : "songs"} (Duets · ${keywords[keywords.length - 1].value})`;
    }
    await anna.page.waitForFunction((w) => document.getElementById("songs-count")!.textContent === w, want, { timeout: 5000 }).catch(() => {});
    const got = (await anna.page.evaluate(`({ count: document.getElementById('songs-count').textContent, button: ${btn}.textContent, active: ${btn}.classList.contains('active'),
      fits: ${btn}.getBoundingClientRect().right <= innerWidth && ${btn}.scrollHeight <= ${btn}.clientHeight + 1 })`)) as { count: string; button: string; active: boolean; fits: boolean };
    check(got.count === want && got.active && got.button.startsWith("Duets") && got.fits, "tapping choices filters the list live; the button names the filters", { got, want });
    await anna.page.click(".filter-sheet button.primary[data-close]");
    await sleep(300);
    await shot(anna.page, "phone-3b-songs-filtered");
    if (origins.length >= 2) {
      // Library: one person's songs; the song sheet names the song's origins.
      const o = origins[origins.length - 1];
      await anna.page.click("#filter");
      await anna.page.click(".filter-sheet .filter-clear");
      await anna.page.locator(".filter-sheet .filter-group").last().locator("button.origin-chip", { hasText: o.value }).click();
      await anna.page.click(".filter-sheet button.primary[data-close]");
      const w = `${o.count} ${o.count === 1 ? "song" : "songs"} (Library: ${o.value})`;
      await anna.page.waitForFunction((x) => document.getElementById("songs-count")!.textContent === x, w, { timeout: 5000 }).catch(() => {});
      check((await anna.page.evaluate("document.getElementById('songs-count').textContent")) === w, "Library: only that person's songs", w);
      await anna.page.locator("li.song button.song-hit").first().click();
      await sleep(400);
      const from = await anna.page.evaluate("document.querySelector('.song-detail .detail-origin')?.textContent");
      check(typeof from === "string" && from.includes(o.value), "the song sheet names the song's origins", from);
      await shot(anna.page, "phone-3c-song-origin");
      await anna.page.click("button.secondary[data-close]");
      await sleep(300);
    }
    // Clear filters: all songs again.
    await anna.page.click("#filter");
    await anna.page.click(".filter-sheet .filter-clear");
    await anna.page.click(".filter-sheet button.primary[data-close]");
    await anna.page.waitForFunction(() => !/\(/.test(document.getElementById("songs-count")!.textContent!), undefined, { timeout: 5000 }).catch(() => {});
    check((await anna.page.evaluate(`${btn}.textContent`)) === "Filter", "Clear filters: the button reads Filter again");
    }
    const f0 = (await game.evaluate("window.__frames")) as number;
    await sleep(4000);
    const f1 = (await game.evaluate("window.__frames")) as number;
    const micState = await anna.page.evaluate("({ conn: document.getElementById('conn').textContent, hidden: document.getElementById('tab-mic').hidden })");
    check(f1 - f0 > 200, "microphone keeps streaming while the guest is on the Songs tab (~100 frames/s)", { frames: f1 - f0, micState });

    // Anna adds a song (name known from the mic tab: not asked again).
    await anna.search(SONG_A);
    await anna.page.locator("li.song button.song-hit").first().click();
    await sleep(500);
    await shot(anna.page, "phone-4-song-details");
    await anna.page.click("button.add");
    const asked = await anna.page.locator("#guest-name").isVisible().catch(() => false);
    check(!asked, "name entered for the microphone is reused (not asked again)");
    const titleA = (await anna.page.waitForFunction(() => window.ugGuest.store.view?.entries.find((e) => e.mine)?.song.title, undefined, { timeout: 5000 }).then((h) => h.jsonValue())) as string;
    check(!!titleA, "Anna adds a song", titleA);

    // --- Ben: no microphone, asked for his name once -------------------------------------
    const ben = await Phone.open(browser, "Ben", `${phoneUrl}#songs`);
    await ben.search(SONG_B1);
    await ben.page.locator("li.song button.song-hit").first().click();
    await ben.page.click("button.add");
    await ben.page.waitForSelector("#guest-name", { timeout: 3000 });
    await shot(ben.page, "phone-5-name-prompt");
    await ben.page.fill("#guest-name", "Ben");
    await ben.page.click(".name-form button[type=submit]");
    await ben.page.waitForFunction(() => window.ugGuest.store.view?.entries.some((e) => e.mine), undefined, { timeout: 5000 });
    const titleB1 = (await ben.view())!.entries.find((e) => e.mine)!.song.title;
    const titleB2 = await ben.add(SONG_B2);
    const asked2 = await ben.page.locator("#guest-name").isVisible().catch(() => false);
    check(!asked2, "Ben is asked for his name only once");

    // Shared queue, live on both phones and in the game.
    await sleep(800);
    const want = [titleA, titleB1, titleB2];
    check(JSON.stringify(titles(await anna.view())) === JSON.stringify(want), "Anna's phone shows the shared queue live", titles(await anna.view()));
    check(JSON.stringify(titles(await gq())) === JSON.stringify(want), "the game sees the same queue", titles(await gq()));
    check((await gq()).entries.map((e) => e.added_by).join() === "Anna,Ben,Ben", "who added what", (await gq()).entries.map((e) => e.added_by));

    // Per-guest cap (set in the game's settings) and the refusal on the phone.
    await game.evaluate("window.ugSettings.update({ queueSlots: 2, queueCountdownS: 10 })");
    await waitOrFail(game, "window.ugQueue.view.config.max_per_guest === 2", "the per-guest cap of 2", 5000);
    await ben.search(SONG_B3);
    await ben.page.locator("li.song button.song-hit").first().click();
    await sleep(400);
    const capText = await ben.page.locator(".sheet-status").textContent();
    const addHidden = await ben.page.locator("button.add").isHidden();
    check(addHidden && /limit is 2/.test(capText ?? ""), "per-guest cap: a third song is refused with an explanation", capText);
    await shot(ben.page, "phone-6-cap-reached");
    await ben.page.click("button.secondary[data-close]");
    const apiCap = await ben.page.evaluate(`fetch('/guest/v1/songs?q=${encodeURIComponent(SONG_B3)}').then(r => r.json()).then(p => fetch('/guest/v1/queue', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Id': localStorage.getItem('ultragecko.deviceId') }, body: JSON.stringify({ song_id: p.items[0].id, name: 'Ben' }) })).then(r => r.status)`);
    check(apiCap === 409, "per-guest cap is enforced by the server too", apiCap);
    await game.evaluate("window.ugSettings.update({ queueSlots: 3 })");
    await waitOrFail(game, "window.ugQueue.view.config.max_per_guest === 3", "the per-guest cap of 3", 5000);

    // Ownership: Ben sees controls only on his own entries; the API refuses the rest.
    await ben.tab("queue");
    await sleep(500);
    const rows = await ben.page.$$eval("#queue li.entry", (lis) => lis.map((li) => ({ mine: li.classList.contains("mine"), controls: !!li.querySelector(".entry-actions") })));
    check(rows.length === 3 && rows.every((r) => r.mine === r.controls) && rows.filter((r) => r.mine).length === 2, "Ben's phone shows controls on his own entries only", rows);
    const annaEntry = (await gq()).entries[0].id;
    const steal = await ben.page.evaluate(`fetch('/guest/v1/queue/${annaEntry}', { method: 'DELETE', headers: { 'X-Device-Id': localStorage.getItem('ultragecko.deviceId') } }).then(r => r.status)`);
    check(steal === 403, "a guest cannot remove someone else's entry", steal);
    const fullApi = await ben.page.evaluate("Promise.all(['/api/v1/settings', '/api/v1/queue', '/api/v1/songs'].map(u => fetch(u).then(r => r.status)))");
    check(JSON.stringify(fullApi) === "[404,404,404]", "the full /api/v1 is not reachable from a phone", fullApi);

    // Ben moves his second song before his first: never ahead of Anna's.
    await ben.page.locator("#queue li.entry.mine").nth(1).locator("button[aria-label^='Move up']").click();
    await waitOrFail(game, `window.ugQueue.view.entries[1]?.song.title === ${JSON.stringify(titleB2)}`, "the guest's reorder", 5000);
    check(JSON.stringify(titles(await gq())) === JSON.stringify([titleA, titleB2, titleB1]), "a guest reorders among their own entries", titles(await gq()));
    await shot(ben.page, "phone-7-queue");

    // --- the game: queue card, manager, host add ----------------------------------------
    const card = await game.evaluate("document.querySelector('.queue-card .queue-next-title')?.textContent");
    check(card === titleA, "song select shows the next queued song", card);
    await shot(game, "game-1-select-queue-card");
    await game.keyboard.press("Control+L");
    await waitOrFail(game, "!document.querySelector('.queue-manager').hidden", "the queue manager", 3000);
    await shot(game, "game-2-queue-manager");
    // Host: move the 3rd entry up, then back down (Shift+arrows), close.
    await game.keyboard.press("ArrowDown");
    await game.keyboard.press("ArrowDown");
    await game.keyboard.press("Shift+ArrowUp");
    await waitOrFail(game, `window.ugQueue.view.entries[1]?.song.title === ${JSON.stringify(titleB1)}`, "the host's reorder", 5000);
    check(JSON.stringify(titles(await gq())) === JSON.stringify([titleA, titleB1, titleB2]), "host reorders anything (Shift+↑)", titles(await gq()));
    await game.keyboard.press("Escape");
    // Host adds the focused song (Ctrl+A) and removes it again from the manager.
    // Focus a playable song that is not queued yet (at start the search field has the focus: ↓ into the list).
    if ((await game.evaluate("window.ugApp.select.zone")) === "toolbar") await game.keyboard.press("ArrowDown");
    for (let i = 0; i < 20; i++) {
      const ok = await game.evaluate("(() => { const s = window.ugApp.select.focused(); return !!s && s.playable && !window.ugQueue.view.entries.some(e => e.song.id === s.id); })()");
      if (ok) break;
      await game.keyboard.press("ArrowRight");
      await sleep(150);
    }
    const focused = (await game.evaluate("window.ugApp.select.focused()?.title")) as string;
    await game.keyboard.press("Control+A");
    await waitOrFail(game, "window.ugQueue.view.entries.length === 4", "the host's added song", 5000);
    const hostAdded = (await gq()).entries[3];
    check(hostAdded?.song.title === focused && hostAdded?.added_by === "Host", "host adds the focused song with Ctrl+A", hostAdded);
    // Songs added here carry no "Host" label, on the phones and in the game.
    await ben.tab("queue");
    await ben.page.waitForFunction(() => document.querySelectorAll("#queue li.entry").length === 4, undefined, { timeout: 5000 });
    const hostRow = await ben.page.evaluate("document.querySelectorAll('#queue li.entry')[3]?.textContent ?? ''");
    check(!/Host/.test(String(hostRow)) && !/Added by/.test(String(hostRow)), "phones show no name for a song the host added", hostRow);
    await game.keyboard.press("Control+L");
    await waitOrFail(game, "!document.querySelector('.queue-manager').hidden", "the queue manager", 3000);
    const hostBy = await game.evaluate("[...document.querySelectorAll('.queue-row-by')].map(e => e.textContent)");
    check(Array.isArray(hostBy) && hostBy.length === 4 && hostBy[3] === "" && hostBy.slice(0, 3).every((t) => !!t), "the game's queue list shows guests' names, none for its own song", hostBy);
    await game.keyboard.press("End"); // "Clear queue"
    await game.keyboard.press("ArrowUp"); // last entry
    // The manager's focus follows the keys on the next render: wait for the last row to be focused.
    await waitOrFail(game, "(() => { const r = [...document.querySelectorAll('.queue-manager .queue-row:not(.clear)')]; return r.length === 4 && r[3].classList.contains('focused'); })()", "the last queue row focused", 3000);
    await game.keyboard.press("Backspace");
    await waitFor(game, "window.ugQueue.view.entries.length === 3", 5000);
    check((await gq()).entries.length === 3, "host removes an entry (Backspace)", titles(await gq()));
    await game.keyboard.press("Escape");
    await ben.page.waitForFunction(() => window.ugGuest.store.view?.entries.length === 3, undefined, { timeout: 5000 }).catch(() => {});
    const benSees = titles(await ben.view());
    check(benSees.length === 3, "phones follow host changes live", benSees);

    // --- phones: votes, favourites, song requests -----------------------------------------
    await anna.tab("queue");
    const voteRow = "#queue li.entry:nth-of-type(3) button.vote";
    await anna.page.locator(voteRow).click();
    await waitOrFail(game, `window.ugQueue.view.entries[1]?.song.title === ${JSON.stringify(titleB2)}`, "the voted song moving up", 5000);
    await waitFor(anna.page, "window.ugGuest.store.view.entries[1]?.voted", 3000);
    const voted = (await anna.page.evaluate("(() => { const v = window.ugGuest.store.view; return { votes: v.entries[1].votes, voted: v.entries[1].voted, left: v.you.votes_left, max: v.you.max }; })()")) as { votes: number; voted: boolean; left: number; max: number };
    check(voted.votes === 1 && voted.voted && voted.left === voted.max - 1, "a vote moves somebody else's song up one place and is spent", voted);
    await sleep(300);
    await shot(anna.page, "phone-11-voted");
    await game.evaluate("window.ugQueue.move(window.ugQueue.view.entries[1].id, 2)");
    await waitOrFail(game, `window.ugQueue.view.entries[1]?.song.title === ${JSON.stringify(titleB1)}`, "the order as before", 5000);

    await ben.search(SONG_B3);
    const favTitle = await ben.page.locator("li.song .song-title").first().textContent();
    await ben.page.locator("li.song button.song-fav").first().click();
    await ben.search("");
    await ben.page.click("#favorites");
    await sleep(500);
    const favs = await ben.page.$$eval("li.song .song-title", (l) => l.map((e) => e.textContent));
    check(favs.length === 1 && favs[0] === favTitle, "the favourites filter shows the marked song only", favs);
    await shot(ben.page, "phone-12-favourites");
    await ben.page.click("#favorites");
    await ben.search("Night Bus To Nowhere");
    await ben.page.click("#request-song");
    await ben.page.fill("#request-artist", "The Commuters");
    await ben.page.fill("#request-note", "the live version");
    await sleep(300);
    await shot(ben.page, "phone-13-request");
    await ben.page.click("#sheet button[type=submit]");
    await waitOrFail(game, "window.ugQueue.view.requests.length === 1 && window.ugQueue.view.requests[0].artist === 'The Commuters'", "the song request in the game", 5000);
    await ben.tab("queue");
    await sleep(2500);
    await shot(ben.page, "phone-14-requests");
    await game.keyboard.press("Control+L");
    await waitOrFail(game, "!document.querySelector('.queue-manager').hidden && !!document.querySelector('.queue-row.wish')", "the request in the queue list", 3000);
    check(!!(await waitFor(game, "window.ugApp.select.preview.position !== null && window.ugApp.select.preview.playingId === window.ugQueue.view.entries[0].song.id", 6000)), "the focused song's preview plays in the queue list");
    const wish = await game.evaluate("document.querySelector('.queue-row.wish .queue-row-note')?.textContent");
    check(wish === "“the live version”" && /the live version/.test((await ben.page.textContent("#requests")) ?? ""), "the request's note shows in the game and on the phone", wish);
    await shot(game, "game-5-queue-requests");
    // With the mouse: the buttons on a row move it and tick a request off.
    const order = () => game.evaluate("window.ugQueue.view.entries.map((e) => e.song.title).join('|')") as Promise<string>;
    const before = await order();
    await game.hover(".queue-row:nth-child(2)");
    await shot(game, "game-5b-queue-mouse");
    await game.click(".queue-row:nth-child(2) .queue-tool[title='Move up']");
    await waitFor(game, `window.ugQueue.view.entries.map((e) => e.song.title).join('|') !== ${JSON.stringify(before)}`, 3000);
    const [t0, t1, ...rest] = before.split("|");
    check((await order()) === [t1, t0, ...rest].join("|"), "a click on ▲ moves a song up", await order());
    await game.hover(".queue-row:nth-child(1)");
    await game.click(".queue-row:nth-child(1) .queue-tool[title='Move down']");
    await waitOrFail(game, `window.ugQueue.view.entries.map((e) => e.song.title).join('|') === ${JSON.stringify(before)}`, "the order as before", 3000);
    await game.hover(".queue-row.wish");
    await game.click(".queue-row.wish .queue-tool");
    check(!!(await waitFor(game, "window.ugQueue.view.requests.length === 0", 3000)), "a click on ✓ ticks the request off");
    await game.keyboard.press("Escape");
    await game.keyboard.press("Escape");
    await ben.search("");

    // Only Anna is active, and always sings, so nobody is asked before a song (join-e2e.mts tests joining).
    await game.evaluate(`(() => { const s = window.ugSettings; window.ugMics().list().forEach((m) => s.setPlayer(m.key, m.label, m.key === ${JSON.stringify(annaKey)})); s.setAlways(${JSON.stringify(annaKey)}, 'Anna', true); })()`);

    // --- Ctrl+N: the next song starts and is now playing ---------------------------------
    await game.keyboard.press("Control+N");
    const playing = await waitFor<boolean>(game, "(window.ugApp.current && 'engine' in window.ugApp.current) && window.ugApp.current.state === 'playing'", 40_000);
    check(!!playing, "Ctrl+N starts the next queued song");
    let v = await gq();
    check(v.now_playing?.song.title === titleA && v.now_playing?.added_by === "Anna" && !titles(v).includes(titleA), "it is now playing and left the queue", { now: v.now_playing?.song.title, queue: titles(v) });
    await anna.tab("queue");
    const header = await anna.page.waitForFunction(() => {
      const t = document.getElementById("now")!.textContent ?? "";
      return /Now playing/.test(t) && /player 1/.test(t) ? t : null;
    }, undefined, { timeout: 8000 }).then((h) => h.jsonValue()).catch(() => null);
    check(!!header, "Anna's phone shows now playing with her lane", header);
    await sleep(1500);
    await shot(anna.page, "phone-8-now-playing");
    await shot(ben.page, "phone-9-now-playing-other-guest");
    const benHeader = await ben.page.locator("#now").textContent();
    check(/Now playing/.test(benHeader ?? "") && /Added by Anna/.test(benHeader ?? "") && !/player 1/.test(benHeader ?? ""), "other guests see who added it, not someone else's lane", benHeader);

    // --- "Something's wrong": on a phone, in the pause menu, on the results ---------------
    const reports = `(window.ugQueue.view.flags ?? []).flatMap((f) => f.reports.map((r) => [f.song.title, r.name, r.reason, r.note, r.at_ms !== null]))`;
    await ben.tab("queue");
    await ben.page.click(".playing-card .flag-link");
    await ben.page.click(".flag-reason:has(input[value=lyrics])");
    await ben.page.fill("#flag-note", "second verse");
    await shot(ben.page, "phone-15-flag");
    await ben.page.click(".flag-form button.primary");
    await waitFor(game, `${reports}.length === 1`, 5000);
    check(JSON.stringify(await game.evaluate(reports)) === JSON.stringify([[titleA, "Ben", "lyrics", "second verse", false]]), "a phone flags the song that is playing", await game.evaluate(reports));
    check((await ben.view())!.flags === undefined, "phones do not get the list of flagged songs");
    await game.keyboard.press("Escape");
    for (let i = 0; i < 3; i++) await game.keyboard.press("ArrowDown");
    await game.keyboard.press("Enter");
    await waitFor(game, `${reports}.length === 2`, 5000);
    check(JSON.stringify(((await game.evaluate(reports)) as unknown[])[1]) === JSON.stringify([titleA, null, null, "", true]), "pause menu: one press saves the flag, with the place in the song", await game.evaluate(reports));
    await game.keyboard.press("ArrowDown");
    await game.keyboard.type("too soon 1");
    await sleep(200);
    await shot(game, "game-2b-flag");
    await game.keyboard.press("Enter");
    await waitFor(game, "!document.querySelector('.flag-panel')", 5000);
    check(JSON.stringify(((await game.evaluate(reports)) as unknown[]).slice(1)) === JSON.stringify([[titleA, null, "ends_early", "too soon 1", true]]), "then a reason and a note complete it", await game.evaluate(reports));
    const menu = await game.evaluate("[window.ugApp.current.state, document.querySelector('.pause-menu:not(.covered) .menu-item:nth-child(4)')?.textContent]");
    check(JSON.stringify(menu) === '["paused","✓ Flagged"]', "the pause menu is back and says so", menu);
    await shot(game, "game-2c-flagged-menu");
    await game.keyboard.press("Escape");
    check(!!(await waitFor(game, "window.ugApp.current.state === 'playing'", 3000)), "Esc goes on singing");

    // --- results hand-off ---------------------------------------------------------------
    await game.evaluate("window.ugApp.current.finish(true, true)");
    await waitOrFail(game, "document.querySelector('.queue-handoff.counting')", "the hand-off countdown", 5000);
    await waitFor(game, "window.ugQueue.view.now_playing === null", 5000);
    const handoff = await game.evaluate("document.querySelector('.queue-handoff')?.textContent");
    check(!!handoff && handoff.includes(titleB1) && handoff.includes("added by Ben") && /Starting in \d+ s/.test(handoff), "results offer the next song with a countdown", handoff);
    v = await gq();
    check(v.now_playing === null, "the finished song is no longer playing", v.now_playing);
    await sleep(1200);
    await shot(game, "game-3-results-handoff-countdown");
    await game.keyboard.press("Control+E");
    await sleep(300);
    await shot(game, "game-3b-results-flag");
    const open = await game.evaluate("[!!document.querySelector('.results > .flag-panel'), !!document.querySelector('.queue-handoff.counting')]");
    await game.keyboard.press("Escape");
    const after = await game.evaluate("[!!document.querySelector('.flag-panel'), 'saved' in window.ugApp.current, document.querySelector('.flag-key')?.textContent]");
    check(JSON.stringify([open, after]) === '[[true,false],[false,true,"✓ Flagged"]]', "Ctrl+E on the results flags the song and stops the countdown; Esc stays on the results", { open, after });
    await game.keyboard.press("ArrowLeft"); // any key cancels
    await sleep(300);
    const cancelled = await game.evaluate("!document.querySelector('.queue-handoff.counting') && !!document.querySelector('.handoff-go')");
    check(!!cancelled, "the countdown is off");
    await shot(game, "game-4-results-handoff-cancelled");
    await sleep(11_000);
    check((await game.evaluate("'saved' in window.ugApp.current")) === true, "after cancelling, nothing starts by itself");
    await game.keyboard.press("Control+N");
    await waitOrFail(game, "(window.ugApp.current && 'engine' in window.ugApp.current) && window.ugApp.current.state === 'playing'", "the offered song to play", 40_000);
    await waitFor(game, `window.ugQueue.view.now_playing?.song.title === ${JSON.stringify(titleB1)}`, 5000);
    v = await gq();
    check(v.now_playing?.song.title === titleB1 && JSON.stringify(titles(v)) === JSON.stringify([titleB2]), "Ctrl+N on the results starts the offered song", { now: v.now_playing?.song.title, queue: titles(v) });

    // Auto-advance: finish, let the countdown run out.
    await game.evaluate("window.ugApp.current.finish(true, true)");
    const auto = await waitFor<boolean>(game, `(window.ugApp.current && 'engine' in window.ugApp.current) && window.ugQueue.view.now_playing?.song.title === ${JSON.stringify(titleB2)}`, 20_000);
    check(!!auto, "auto-advance starts the next song after the countdown");
    check(titles(await gq()).length === 0, "queue is empty now", titles(await gq()));

    // Quitting (skipping) a song: it leaves, nothing is playing.
    await waitOrFail(game, "window.ugApp.current.state === 'playing'", "the auto-advanced song to play", 40_000);
    await game.keyboard.press("Escape");
    await game.keyboard.press("ArrowUp"); // wraps to the last item: quit
    await game.keyboard.press("Enter");
    await waitOrFail(game, "window.ugApp.current === window.ugApp.select", "song select after quitting", 5000);
    // The screen changes at once; the view only when the DELETE response (or its SSE event) arrives.
    await waitFor(game, "window.ugQueue.view.now_playing === null && window.ugQueue.view.entries.length === 0", 5000);
    v = await gq();
    check(v.now_playing === null && v.entries.length === 0, "a quit song is removed (not requeued)", v);
    // Ctrl+N with nothing queued: refused ("can't do that" sound, theme/ui-sounds.ts), song select stays.
    const n0 = (await game.evaluate("window.ugSfx.playedCount")) as number;
    await game.keyboard.press("Control+N");
    await sleep(300);
    const { all, count } = (await game.evaluate("({ all: window.ugSfx.played.slice(), count: window.ugSfx.playedCount })")) as { all: string[]; count: number };
    const refused = count === n0 ? [] : all.slice(-(count - n0));
    const stays = await game.evaluate("window.ugApp.current === window.ugApp.select");
    if (n0 > 0) check(JSON.stringify(refused) === '["deny"]' && stays, "Ctrl+N with an empty queue is refused (deny sound, song select stays)", { refused, stays });
    else check(!!stays, "Ctrl+N with an empty queue does nothing (audio not running: sound not checked)");

    // A game UI reload mid-song puts the song back in front; the queue lives on the server.
    const titleB3 = await anna.add(SONG_B3);
    // Ctrl+N sings the game's own view of the queue: wait until it has the new entry.
    await waitOrFail(game, `window.ugQueue.view.entries[0]?.song.title === ${JSON.stringify(titleB3)}`, "the game to see the new entry", 5000);
    await game.keyboard.press("Control+N");
    await waitOrFail(game, "(window.ugApp.current && 'engine' in window.ugApp.current)", "the sing screen", 20_000);
    await waitOrFail(game, "window.ugQueue.view.now_playing !== null", "now playing", 5000);
    await game.reload();
    // After the reload the stale "now playing" is put back in front (the UI's start-up DELETE ?requeue).
    await waitOrFail(game, "!!window.ugQueue?.view && window.ugQueue.view.now_playing === null && window.ugQueue.view.entries.length === 1", "the requeue after the reload", 30_000).catch((e) => info(String(e)));
    v = await gq();
    check(v.now_playing === null && titles(v)[0]?.toLowerCase().includes(SONG_B3.split(" ")[0]), "after a game UI reload the interrupted song is back in front", { now: v.now_playing, queue: titles(v) });
    const persisted = JSON.parse(readFileSync(path.join(dataDir, "queue.json"), "utf8")) as { entries: { song: { title: string } }[] };
    check(persisted.entries.length === 1, "queue is persisted in the data dir", persisted.entries.map((e) => e.song.title));

    // Direct start from song select still works and does not touch the queue.
    // The grid must be loaded again after the reload; it starts on the search field with no
    // song selected (Enter there goes into the list, a second Enter sings the first song).
    await waitOrFail(game, "!!window.ugApp?.select.list?.loaded && window.ugApp.select.list.total > 0", "the song list after the reload", 30_000);
    const fresh = (await game.evaluate("({ zone: window.ugApp.select.zone, i: window.ugApp.select.focusIndex, search: !!document.querySelector('.tool.search.focused') })")) as { zone: string; i: number; search: boolean };
    check(fresh.zone === "toolbar" && fresh.i === -1 && fresh.search, "after a reload song select starts on the search field, no song selected", fresh);
    await game.keyboard.press("Enter");
    await waitOrFail(game, "!!window.ugApp?.select.focused() && window.ugApp.select.zone === 'grid'", "Enter on the search field selects the first song", 5000);
    await game.keyboard.press("Enter");
    await waitOrFail(game, "(window.ugApp.current && 'engine' in window.ugApp.current)", "the directly started song", 20_000);
    await waitOrFail(game, "window.ugQueue.view.now_playing !== null", "now playing", 5000);
    v = await gq();
    check(v.now_playing?.entry_id === null && v.entries.length === 1, "a song started directly plays without touching the queue", { now: v.now_playing, queue: titles(v) });
    await game.keyboard.press("Escape");
    await game.keyboard.press("ArrowUp");
    await game.keyboard.press("Enter");
    await waitFor(game, "window.ugApp.current === window.ugApp.select", 5000);
    await anna.tab("queue");
    await sleep(500);
    await shot(anna.page, "phone-10-queue-own-entry");

    await songTags(game, anna);
    await anna.tab("mic");
    const conn = await anna.page.locator("#conn").textContent();
    check(conn === "connected", "the microphone is still connected at the end", conn);
  } finally {
    await browser?.close();
    await closeApp(app);
    rmSync(dataDir, { recursive: true, force: true });
  }
  const failures = failureCount();
  console.log(failures === 0 ? "\nQUEUE E2E PASSED" : `\nQUEUE E2E FAILED (${failures})`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
