/**
 * End-to-end test of joining a song ("Who's singing?") with the real server, the real game UI
 * in Electron (window shown, unfocused; Chromium's fake inputs) and headless Chromium phones.
 *
 *   node e2e/join-e2e.mts [--library /path/to/Songs] [--shots DIR]
 *
 * Needs the built server, UI, phone page and shell (see README). Default library: the
 * generated demo library. Settings and the queue are written to a temporary data dir.
 *
 * Checks: the overlay opens for a song picked by hand and the song stays silent behind it;
 * number keys, arrows + Space and the mouse join and leave; the countdown (none by hand until
 * everyone is in, 15 s / 5 s after auto-advance, cancelled for good by another key); the
 * lanes are the singers in joining order; joining the next song on the results; a queued song
 * leaves the queue when it starts, not when the overlay opens; Esc keeps it. Phones: the card
 * on every tab, joining turns the microphone on (and asks for a name), at most four, leaving,
 * "You sing as the yellow gecko", a phone the host switched off; a phone that drops out keeps
 * its place. Fixed singers: nobody is asked.
 */
import { _electron as electron, chromium, type Browser, type ElectronApplication, type Page } from "playwright-core";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { automate, check, closeApp, failureCount, findChromium, gameLaunch, gameWindow, library, opt, ROOT, sleep, waitFor, waitOrFail } from "./lib.mts";

const lib = library();
const shots = path.resolve(opt("shots", path.join(ROOT, "testdata/generated/join-e2e-shots"))!);
mkdirSync(shots, { recursive: true });

const PANEL = "!!document.querySelector('.join-panel')";
const PLAYING = "window.ugApp.current?.state === 'playing'";
const SELECT = "window.ugApp.show(window.ugApp.select)";

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: path.join(shots, `${name}.png`) });
}

/** "Starting in 15 s · any key cancels", "" or a hint. */
const status = (game: Page) => game.evaluate("document.querySelector('.join-status')?.textContent ?? null") as Promise<string | null>;
const names = (game: Page) => game.evaluate("[...document.querySelectorAll('.join-place-name')].map((e) => e.textContent).join()") as Promise<string>;
const queued = (game: Page) => game.evaluate("window.ugQueue.view.entries.length") as Promise<number>;

/** Waits until the overlay's places show `want` ("Free" for free ones). */
async function places(game: Page, want: string, what: string): Promise<void> {
  const ok = await waitFor(game, `[...document.querySelectorAll('.join-place-name')].map((e) => e.textContent).join() === ${JSON.stringify(want)}`, 4000);
  check(!!ok, what, await names(game));
}

async function quitSong(game: Page): Promise<void> {
  await game.evaluate(SELECT);
  await game.evaluate("window.ugQueue.stopped()");
}

async function byHand(game: Page, songs: string[]): Promise<void> {
  console.log("\n# A song picked by hand");
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])})`);
  await waitOrFail(game, PANEL, "the overlay");
  await waitOrFail(game, "document.querySelectorAll('.join-row').length === 3", "the three players");
  await sleep(1500);
  await shot(game, "1-overlay");
  check((await game.evaluate("window.ugApp.current.state")) === "joining" && !(await game.evaluate("window.ugApp.current.engine.playing")), "the song waits behind the overlay");
  await game.keyboard.press("Enter");
  await sleep(300);
  check((await game.evaluate(PANEL)) as boolean, "Enter with nobody joined does nothing");
  await game.keyboard.press("2");
  await places(game, "Player 2,Free,Free,Free", "2 joins player 2 as the first gecko");
  check((await status(game)) === "", "picked by hand, not everyone in: no countdown", await status(game));
  await game.keyboard.press("ArrowUp");
  await game.keyboard.press("Space");
  await places(game, "Player 2,Player 1,Free,Free", "↑ and Space join player 1");
  await game.click(".join-row:nth-child(3)");
  await places(game, "Player 2,Player 1,Player 3,Free", "a click joins player 3");
  check(!!(await waitFor(game, "/Starting in [45] s/.test(document.querySelector('.join-status').textContent)", 2000)), "everyone connected is in: 5 s countdown", await status(game));
  await shot(game, "2-everyone-in");
  await game.keyboard.press("2");
  await places(game, "Free,Player 1,Player 3,Free", "2 again: leaves, the others keep their gecko");
  check((await status(game)) === "", "not everyone in any more: the countdown stops", await status(game));
  await game.keyboard.press("2");
  await waitOrFail(game, "/Starting/.test(document.querySelector('.join-status').textContent)", "the countdown again", 3000);
  await game.keyboard.press("Escape");
  await sleep(200);
  check(((await game.evaluate(PANEL)) as boolean) && (await status(game)) === "", "Esc first stops the countdown");
  await game.keyboard.press("3");
  await game.keyboard.press("3");
  await sleep(500);
  check((await status(game)) === "", "a cancelled countdown does not come back", await status(game));
  check((await game.evaluate("window.ugQueue.view.now_playing")) === null, "nothing is playing yet");
  await game.keyboard.press("Enter");
  await waitOrFail(game, PLAYING, "the song playing", 30_000);
  const lanes = await game.evaluate("window.ugApp.current.players.map((p) => `${p.slot} ${p.name}`).join()");
  check(lanes === "0 Player 2,1 Player 1,2 Player 3", "Enter starts it; the lanes are the singers in gecko order", lanes);
  check(!!(await waitFor(game, "window.ugQueue.view.now_playing && !window.ugQueue.view.lineup", 3000)), "now playing; nobody can join any more");
  await shot(game, "3-singing");
  await quitSong(game);

  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])})`);
  await waitOrFail(game, "document.querySelectorAll('.join-place').length === 4", "the overlay again");
  await places(game, "Free,Free,Free,Free", "the next song starts with nobody in");
  await game.keyboard.press("Escape");
  await waitOrFail(game, "window.ugApp.current === window.ugApp.select", "Esc without a countdown going back", 3000);
  check(!!(await waitFor(game, "!window.ugQueue.view.lineup", 3000)), "going back closes the line-up");
}

async function fromTheQueue(game: Page, songs: string[]): Promise<void> {
  console.log("\n# The next song in the queue");
  await game.evaluate(`(async () => { await window.ugQueue.add(${JSON.stringify(songs[1])}); await window.ugQueue.add(${JSON.stringify(songs[2])}); })()`);
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])}, { singers: [{ slot: 0, key: null, name: 'X', difficulty: 'easy' }], toMs: 1500 })`);
  await waitOrFail(game, "document.querySelectorAll('.queue-handoff .join-place').length === 4 && !!window.ugQueue.view.lineup", "the places on the results card", 30_000);
  await game.keyboard.press("1");
  await places(game, "Player 1,Free,Free,Free", "a number key joins on the results");
  check((await game.evaluate("!!document.querySelector('.queue-handoff.counting')")) as boolean, "joining does not cancel the results' countdown");
  await shot(game, "4-results");
  await waitOrFail(game, PANEL, "the overlay after the results", 15_000);
  await places(game, "Player 1,Free,Free,Free", "who joined on the results is in");
  check(!!(await waitFor(game, "/Starting in 1[2-5] s/.test(document.querySelector('.join-status').textContent)", 2000)), "15 s to join", await status(game));
  check((await queued(game)) === 2, "the song is still in the queue", await queued(game));
  await game.keyboard.press("2");
  await game.keyboard.press("3");
  check(!!(await waitFor(game, "/Starting in [1-5] s/.test(document.querySelector('.join-status').textContent)", 2000)), "everyone in: down to 5 s", await status(game));
  await waitOrFail(game, PLAYING, "the song starting by itself", 30_000);
  check(!!(await waitFor(game, "window.ugQueue.view.entries.length === 1", 3000)), "it left the queue when it started");
  await quitSong(game);

  await sleep(300);
  await game.keyboard.press("Control+N");
  await waitOrFail(game, `${PANEL} && !!window.ugQueue.view.lineup`, "the overlay for the queued song");
  await game.keyboard.press("1");
  await sleep(400);
  await game.keyboard.press("Escape");
  await waitOrFail(game, "window.ugApp.current === window.ugApp.select", "song select", 3000);
  await sleep(400);
  check((await queued(game)) === 1, "Esc keeps the song in the queue", await queued(game));

  console.log("\n# Always the same singers");
  await game.evaluate("(() => { const k = window.ugMics().players().map((p) => p.key); window.ugSettings.update({ singerMode: 'fixed', fixedSingers: [k[2], k[0]] }); })()");
  await game.keyboard.press("Control+N");
  await waitOrFail(game, PLAYING, "the song starting without asking", 30_000);
  const lanes = await game.evaluate("window.ugApp.current.players.map((p) => p.name).join()");
  check(lanes === "Player 3,Player 1" && (await queued(game)) === 0, "fixed singers: nobody is asked, in the chosen order", lanes);
  await game.evaluate("window.ugSettings.update({ singerMode: 'ask', fixedSingers: [] })");
  await quitSong(game);
}

const JOIN = "#join-button";
const card = (p: Page) => p.evaluate("document.querySelector('#join:not([hidden]) .join-state')?.textContent ?? null") as Promise<string | null>;
const cardShows = (p: Page, re: RegExp) => waitFor(p, `${re}.test(document.querySelector('#join:not([hidden]) .join-state')?.textContent ?? '')`, 12_000);

async function openPhone(browser: Browser, url: string, name: string | null): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, ignoreHTTPSErrors: true, permissions: ["microphone"] });
  await automate(context);
  // `__down`: reconnecting fails, as while a phone has no Wi-Fi.
  await context.addInitScript("window.WebSocket = new Proxy(window.WebSocket, { construct: (W, [url]) => new W(window.__down ? 'wss://127.0.0.1:1/' : url) })");
  if (name) await context.addInitScript(`localStorage.setItem('ultragecko.name', ${JSON.stringify(name)})`);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => check(false, `no exception on ${name ?? "the nameless"} phone`, e.message));
  await page.goto(url);
  return page;
}

async function phones(game: Page, browser: Browser, url: string, songs: string[]): Promise<void> {
  console.log("\n# Phones");
  // One local player, so four places are not enough for everyone.
  await game.evaluate("window.ugMics().players().slice(1).forEach((p) => window.ugSettings.setPlayer(p.key, p.key, false))");
  const [anna, ben, cleo, dan] = await Promise.all([openPhone(browser, url, "Anna"), openPhone(browser, url, null), openPhone(browser, url, "Cleo"), openPhone(browser, url, "Dan")]);
  await anna.click("#start");
  await waitOrFail(game, "window.ugMics().players().some((p) => p.name === 'Anna' && p.connected)", "Anna's phone being a player by itself");
  check((await card(anna)) === null, "no card while no song is open");
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])})`);
  await waitOrFail(game, PANEL, "the overlay");
  await anna.click(".tabbar a[data-tab=songs]");
  check(!!(await cardShows(anna, /4 places left/)), "the card shows on the Songs tab", await card(anna));
  await anna.click(JOIN);
  check(!!(await cardShows(anna, /you are the blue gecko/)), "Anna joins", await card(anna));
  await shot(anna, "5-phone-joined");
  // Ben never started the microphone nor gave a name.
  await ben.click(JOIN);
  await ben.fill("#guest-name", "Ben");
  await ben.click("#sheet button[type=submit]");
  check(!!(await cardShows(ben, /you are the yellow gecko/)), "joining asks for a name and turns the microphone on", await card(ben));
  await places(game, "Anna,Ben,Free,Free", "the game shows both");
  await game.keyboard.press("1");
  check(!!(await waitFor(game, "/Starting in [45] s/.test(document.querySelector('.join-status').textContent)", 3000)), "phones that only browse do not count: everyone is in", await status(game));
  await game.keyboard.press("ArrowDown"); // stops the countdown
  await cleo.click(JOIN);
  check(!!(await cardShows(cleo, /you are the orange gecko/)), "Cleo takes the last place", await card(cleo));
  check(!!(await cardShows(dan, /All places taken/)) && (await dan.locator(JOIN).count()) === 0, "Dan sees that all places are taken", await card(dan));
  await cleo.click(JOIN);
  check(!!(await cardShows(dan, /1 place left/)), "Cleo leaves: a place is free again", await card(dan));

  // A phone that drops out keeps its place and comes back to it.
  await ben.evaluate("window.__down = true; window.ugMic.drop()");
  check(!!(await waitFor(game, "document.querySelectorAll('.join-place.taken.offline').length === 1", 8000)), "Ben's connection drops: his place is kept", await names(game));
  await ben.evaluate("window.__down = false");
  check(!!(await waitFor(game, "document.querySelectorAll('.join-place.taken.offline').length === 0", 15_000)), "and he is back in it", await names(game));

  await game.keyboard.press("Enter");
  await waitOrFail(game, PLAYING, "the song playing", 30_000);
  const lanes = await game.evaluate("window.ugApp.current.players.map((p) => p.name).join()");
  check(lanes === "Anna,Ben,Player 1", "the lanes are who joined", lanes);
  const sings = await waitFor(ben, "/You sing as the yellow gecko/.test(document.getElementById('now').textContent) && /yellow gecko/.test(document.getElementById('seat').textContent)", 8000);
  check(!!sings && (await card(ben)) === null, "Ben's phone says who he sings as; the card is gone");
  await shot(ben, "6-phone-singing");
  await quitSong(game);

  // Switched off by the host: told so instead of silently left out.
  await game.evaluate("(() => { const b = window.ugMics().list().find((m) => m.label === 'Ben'); window.ugSettings.setPlayer(b.key, b.label, false); })()");
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[1])})`);
  await cardShows(ben, /places left/);
  await ben.click(JOIN);
  check(!!(await waitFor(ben, "/doesn't have this phone as a player/.test(document.getElementById('toast').textContent)", 12_000)), "a phone the host switched off is told so");
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ug-join-e2e-"));
  let app: ElectronApplication | null = null;
  let browser: Browser | null = null;
  try {
    app = await electron.launch({
      ...gameLaunch(["--automation", "--library", lib.dir, "--data-dir", dataDir, "--inactive", "--window-size=1280x720", "--use-fake-device-for-media-stream"]),
      timeout: 60_000,
    });
    const game = await gameWindow(app);
    game.on("pageerror", (e) => check(false, "no exception in the game", e.message));
    await waitOrFail(game, "window.ugApp?.current && window.ugMics().list().filter((m) => m.connected && m.key.endsWith('#L')).length >= 3", "the fake inputs", 30_000);
    const songs = await waitOrFail<string[]>(
      game,
      "fetch('/api/v1/scan').then((r) => r.json()).then((s) => !s.running && fetch('/api/v1/songs?limit=60').then((r) => r.json()).then((r) => { const l = r.items.filter((s) => s.playable && !s.duet).map((s) => s.id); return l.length >= 3 ? l : null; }))",
      "three songs",
      120_000,
    );
    // The phones' address, as the QR code card shows it.
    const url = await waitOrFail<string>(game, "[...document.querySelectorAll('.mics *')].map((e) => (e.children.length ? '' : e.textContent)).find((t) => /^https:.*\\/mic$/.test(t))", "the phones' address");
    await game.evaluate("window.ugMics().list().filter((m) => m.key.endsWith('#L')).forEach((m, i) => { window.ugSettings.setPlayer(m.key, m.label, true); window.ugSettings.updateMic(m.key, m.label, { name: `Player ${i + 1}` }); })");
    await game.evaluate(SELECT);
    await sleep(500);
    await byHand(game, songs);
    await fromTheQueue(game, songs);
    browser = await chromium.launch({
      executablePath: findChromium(),
      headless: true,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--ignore-certificate-errors"],
    });
    await phones(game, browser, url.replace(/\/\/[^:/]+/, "//127.0.0.1"), songs);
  } catch (e) {
    check(false, "the test runs through", e instanceof Error ? (e.stack ?? e.message) : String(e));
  } finally {
    await browser?.close();
    if (app) await closeApp(app);
    rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(failureCount() ? `\n${failureCount()} check(s) failed` : "\nAll checks passed");
}

await main();
