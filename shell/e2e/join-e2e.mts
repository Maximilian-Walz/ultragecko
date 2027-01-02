/**
 * End-to-end test of joining a song ("Who's singing?") with the real server, the real game UI
 * in Electron (window shown, unfocused; Chromium's fake inputs) and headless Chromium phones.
 *
 *   node e2e/join-e2e.mts [--library /path/to/Songs] [--shots DIR]
 *
 * Needs the built server, UI, phone page and shell (see CONTRIBUTING.md). Default library: the
 * generated demo library. Settings and the queue are written to a temporary data dir.
 *
 * Checks: the overlay opens for a song picked by hand and the song stays silent behind it;
 * number keys, arrows + Space and the mouse join and leave; the countdown (none by hand until
 * everyone is in, 15 s / 5 s after auto-advance, cancelled for good by another key); the
 * lanes are the singers in joining order; joining the next song on the results; a queued song
 * leaves the queue when it starts, not when the overlay opens; Esc keeps it. Phones: the card
 * on every tab, joining turns the microphone on (and asks for a name), at most nine, leaving,
 * "You sing as the orange gecko" (the one the name gets), changing the gecko, a phone the host switched off; a phone that drops out keeps
 * its place. Who always sings is in from the start; when nobody
 * else could join, nobody is asked. The switch on the phone and the one in the game are the
 * same: off, the phone lets go of its microphone and sends nothing. A duet asks who sings which
 * part: changed on the phone and in the game, each sees the other's. A phone whose connections
 * or microphone died while it slept gets them back by itself. The mouse: a click on the results
 * stays there, Continue goes on; Back buttons; a local player's gecko.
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
  await places(game, "Free,Free,Free", "three active microphones: three places");
  await sleep(1500);
  await shot(game, "1-overlay");
  check((await game.evaluate("window.ugApp.current.state")) === "joining" && !(await game.evaluate("window.ugApp.current.engine.playing")), "the song waits behind the overlay");
  await game.keyboard.press("Enter");
  await sleep(300);
  check((await game.evaluate(PANEL)) as boolean, "Enter with nobody joined does nothing");
  await game.keyboard.press("2");
  await places(game, "Player 2,Free,Free", "2 joins player 2 as the first gecko");
  check((await status(game)) === "", "picked by hand, not everyone in: no countdown", await status(game));
  await game.keyboard.press("ArrowUp");
  await game.keyboard.press("Space");
  await places(game, "Player 2,Player 1,Free", "↑ and Space join player 1");
  await game.click(".join-row:nth-child(3)");
  await places(game, "Player 2,Player 1,Player 3", "a click joins player 3");
  check(!!(await waitFor(game, "/Starting in [45] s/.test(document.querySelector('.join-status').textContent)", 2000)), "everyone connected is in: 5 s countdown", await status(game));
  await shot(game, "2-everyone-in");
  await game.keyboard.press("2");
  await places(game, "Free,Player 1,Player 3", "2 again: leaves, the others keep their gecko");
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
  await waitOrFail(game, "document.querySelectorAll('.join-place').length === 3", "the overlay again");
  await places(game, "Free,Free,Free", "the next song starts with nobody in");
  await game.keyboard.press("Escape");
  await waitOrFail(game, "window.ugApp.current === window.ugApp.select", "Esc without a countdown going back", 3000);
  check(!!(await waitFor(game, "!window.ugQueue.view.lineup", 3000)), "going back closes the line-up");
}

async function fromTheQueue(game: Page, songs: string[]): Promise<void> {
  console.log("\n# The next song in the queue");
  await game.evaluate("window.ugSettings.update({ queueCountdownS: 10 })");
  await game.evaluate(`(async () => { await window.ugQueue.add(${JSON.stringify(songs[1])}); await window.ugQueue.add(${JSON.stringify(songs[2])}); })()`);
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])}, { singers: [{ slot: 0, key: null, name: 'X', difficulty: 'easy' }], toMs: 1500 })`);
  await waitOrFail(game, "document.querySelectorAll('.queue-handoff .join-place').length === 3 && !!window.ugQueue.view.lineup", "the places on the results card", 30_000);
  await game.keyboard.press("1");
  await places(game, "Player 1,Free,Free", "a number key joins on the results");
  check((await game.evaluate("!!document.querySelector('.queue-handoff.counting')")) as boolean, "joining does not cancel the results' countdown");
  await shot(game, "4-results");
  await waitOrFail(game, PANEL, "the overlay after the results", 20_000);
  await places(game, "Player 1,Free,Free", "who joined on the results is in");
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

  console.log("\n# Always sings");
  const always = (list: string) => game.evaluate(`(() => { const s = window.ugSettings, p = window.ugMics().players(); p.forEach((m) => s.setAlways(m.key, m.key, false)); ${list}.forEach((i) => s.setAlways(p[i].key, p[i].key, true)); })()`);
  await always("[2]");
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])})`);
  await waitOrFail(game, PANEL, "the overlay for the others");
  await places(game, "Player 3,Free,Free", "who always sings is in from the start");
  await game.keyboard.press("1");
  await places(game, "Player 3,Player 1,Free", "the others join the places left");
  await shot(game, "7-always");
  await game.keyboard.press("ArrowDown");
  await game.keyboard.press("Escape");
  await waitOrFail(game, "window.ugApp.current === window.ugApp.select", "song select", 3000);
  await always("[2, 0, 1]");
  await game.keyboard.press("Control+N");
  await waitOrFail(game, PLAYING, "the song starting without asking", 30_000);
  const lanes = await game.evaluate("window.ugApp.current.players.map((p) => p.name).join()");
  check(lanes === "Player 3,Player 1,Player 2" && (await queued(game)) === 0, "everyone always sings: nobody is asked, each has their gecko", lanes);
  await always("[]");
  await quitSong(game);
}

/** What only worked with keys: going back, a player's gecko, leaving the results. */
async function byMouse(game: Page, songs: string[]): Promise<void> {
  console.log("\n# With the mouse");
  const screen = () => game.evaluate("document.querySelector('#app > .screen').className") as Promise<string>;
  const on = (sel: string) => waitFor(game, `!!document.querySelector(${JSON.stringify(`#app > ${sel}`)})`, 3000);
  await game.evaluate("window.ugApp.settings()");
  await game.click(".back-btn");
  check(!!(await on(".select")) || (await game.evaluate("window.ugApp.current === window.ugApp.select")) === true, "Settings: ‹ Back", await screen());
  await game.evaluate("window.ugApp.micSetup(() => window.ugApp.show(window.ugApp.select))");
  await sleep(300);
  await game.click(".mic-line.is-player .mic-look.editable");
  check(!!(await on(".geckos")), "a click on a local player's gecko opens it", await screen());
  await shot(game, "11-gecko");
  await game.click(".geckos .back-btn");
  check(!!(await on(".mics")), "‹ Back to the microphones", await screen());
  await game.click(".mic-line.is-player .gecko-edit");
  check(!!(await on(".geckos")), "so does Change", await screen());
  await game.click(".geckos .key-btn[data-press=back]");
  await on(".mics");
  await shot(game, "12-mics");
  await game.click(".mics .back-btn");
  check((await game.evaluate("window.ugApp.current === window.ugApp.select")) === true, "Microphones & players: ‹ Back", await screen());

  await game.click(".select-hints [data-press=filter]");
  check(!!(await waitFor(game, "!!document.querySelector('.filter-panel:not([hidden])')", 2000)), "the song list's key hints: Filter opens the panel");
  await game.click(".select-foot");
  check(!!(await waitFor(game, "!document.querySelector('.filter-panel:not([hidden])')", 2000)), "a click beside it closes it");
  await game.click(".queue-keys [data-press=queueOpen]");
  check(!!(await waitFor(game, "!!document.querySelector('.queue-manager')", 2000)), "List opens the queue");
  await game.keyboard.press("Escape");
  await sleep(300);

  await game.evaluate(`window.ugQueue.add(${JSON.stringify(songs[1])})`);
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])}, { singers: [{ slot: 0, key: null, name: 'X', difficulty: 'easy' }], toMs: 1500 })`);
  await waitOrFail(game, "!!document.querySelector('.queue-handoff.counting')", "the results counting down", 30_000);
  await game.click(".results h1");
  await game.mouse.click(5, 400);
  await sleep(300);
  check(!!(await on(".results")) && !!(await game.evaluate("!!document.querySelector('.queue-handoff.counting')")), "a click on the results does nothing", await screen());
  await shot(game, "13-results");
  await game.click(".results .go-btn");
  await sleep(300);
  check((await game.evaluate("window.ugApp.current === window.ugApp.select")) === true, "Continue goes on at once", await screen());
  await game.evaluate("window.ugQueue.clear()");
}

/** Who sings which part, once the song is about to start. */
async function duetParts(game: Page, anna: Page, duet: string): Promise<void> {
  console.log("\n# Duet parts");
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(duet)})`);
  await cardShows(anna, /Sing this song/);
  await anna.click(JOIN);
  await cardShows(anna, /You're in/);
  await game.keyboard.press("1");
  await waitFor(game, "document.querySelectorAll('.join-place.taken').length === 2", 3000);
  await game.keyboard.press("Enter");
  await waitOrFail(game, "!!document.querySelector('.parts-list')", "the game asking for the parts", 30_000);
  check(!!(await cardShows(anna, /Which part do you sing/)), "the phone asks, too", await card(anna));
  const voices = (await anna.evaluate("window.ugGuest.store.view.now_playing.parts.voices")) as string[];
  const inGame = "[...document.querySelectorAll('.parts-row')].find((r) => r.textContent.startsWith('Anna')).querySelector('.parts-voice > span').textContent";
  const onPhone = "document.querySelector('#join .join-voices [aria-pressed=true]')?.textContent";
  const now = voices.indexOf((await game.evaluate(inGame)) as string);
  const other = voices[(now + 1) % voices.length];
  await anna.locator("#join .join-voices button").nth((now + 1) % voices.length).click();
  check(!!(await waitFor(game, `${inGame} === ${JSON.stringify(other)}`, 3000)), "changed on the phone: the game follows", await game.evaluate(inGame));
  await shot(game, "14-parts");
  await shot(anna, "14-phone-parts");
  await game.locator(".parts-row", { hasText: "Anna" }).locator(".arrow").first().click();
  check(!!(await waitFor(anna, `${onPhone} === ${JSON.stringify(voices[now])} || ${voices.length} > 2`, 3000)), "changed in the game: the phone follows", await anna.evaluate(onPhone));
  await anna.locator("#join .join-voices button").nth((now + 1) % voices.length).click();
  await waitFor(game, `${inGame} === ${JSON.stringify(other)}`, 3000);
  await game.click(".parts-panel .go-btn");
  await waitOrFail(game, PLAYING, "the duet playing", 30_000);
  const track = await game.evaluate("window.ugApp.current.players.find((p) => p.name === 'Anna').track");
  check(track === (now + 1) % voices.length, "a click on Start song: Anna sings what she chose", track);
  check(!!(await waitFor(anna, "document.getElementById('join').hidden", 3000)), "the phone's card is gone");
  await game.mouse.move(300, 300);
  await game.mouse.move(320, 320);
  await sleep(300);
  await shot(game, "15-menu-button");
  await game.click(".sing-menu-button .key-btn");
  check((await game.evaluate("window.ugApp.current.state")) === "paused", "moving the mouse shows a button for the pause menu");
  await quitSong(game);
}

/** A phone that slept: what died meanwhile comes back without a reload. */
async function afterSleep(game: Page, anna: Page): Promise<void> {
  console.log("\n# A phone that slept");
  const heard = "performance.now() - (window.ugMics().live(window.ugMics().list().find((m) => m.label === 'Anna').key)?.lastFrameAt ?? 0) < 400";
  await waitOrFail(game, heard, "Anna's phone being heard", 5000);
  await anna.evaluate("window.__tracks.forEach((t) => t.stop())");
  check(!!(await waitFor(anna, "window.__tracks.at(-1).readyState === 'live'", 6000)) && !!(await waitFor(game, heard, 3000)), "the phone took the microphone away: it is opened again");
  check(!!(await waitFor(anna, "document.getElementById('resume').hidden", 3000)), "without asking for a tap");
  // No Wi-Fi for a while: long waits between attempts, until the page is looked at again.
  await anna.evaluate("window.__down = true; window.ugMic.drop()");
  await waitOrFail(anna, "/retrying in 10/.test(document.getElementById('conn').textContent)", "the long wait", 15_000);
  await anna.evaluate("window.__down = false; window.dispatchEvent(new Event('online'))");
  check(!!(await waitFor(anna, "document.getElementById('conn').textContent === 'connected'", 1500)), "back online: connected at once", await anna.textContent("#conn"));
  // Connections that are dead but still look open: neither socket nor stream has said anything for long.
  const id = await anna.textContent("#micid");
  await anna.evaluate("(() => { window.__ws.onmessage = null; const now = Date.now.bind(Date); Date.now = () => now() + 60_000; })()");
  check(!!(await waitFor(anna, `document.getElementById('conn').textContent === 'connected' && document.getElementById('micid').textContent !== ${JSON.stringify(id)}`, 5000)), "a silent connection is replaced", await anna.textContent("#micid"));
  check(!!(await waitFor(game, heard, 5000)), "and the game hears the phone");
  await sleep(6000);
  check((await anna.evaluate("window.ugGuest.store.connected")) === true, "the live queue, too");
}

const JOIN = "#join-button";
const card = (p: Page) => p.evaluate("document.querySelector('#join:not([hidden]) .join-state')?.textContent ?? null") as Promise<string | null>;
const cardShows = (p: Page, re: RegExp) => waitFor(p, `${re}.test(document.querySelector('#join:not([hidden]) .join-state')?.textContent ?? '')`, 12_000);

async function openPhone(browser: Browser, url: string, name: string | null): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, ignoreHTTPSErrors: true, permissions: ["microphone"] });
  await automate(context);
  // `__down`: reconnecting fails, as while a phone has no Wi-Fi.
  await context.addInitScript("window.WebSocket = new Proxy(window.WebSocket, { construct: (W, [url]) => (window.__ws = new W(window.__down ? 'wss://127.0.0.1:1/' : url)) })");
  await context.addInitScript(
    "window.__tracks = []; const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = async (c) => { const s = await gum(c); window.__tracks.push(...s.getTracks()); return s; }",
  );
  if (name) await context.addInitScript(`localStorage.setItem('ultragecko.name', ${JSON.stringify(name)})`);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => check(false, `no exception on ${name ?? "the nameless"} phone`, e.message));
  await page.goto(url);
  return page;
}

async function phones(game: Page, browser: Browser, url: string, songs: string[], duet: string | null): Promise<void> {
  console.log("\n# Phones");
  // One local player; more are made up where the nine places must fill.
  await game.evaluate("window.ugMics().players().slice(1).forEach((p) => window.ugSettings.setPlayer(p.key, p.key, false))");
  const [anna, ben, cleo, dan] = await Promise.all([openPhone(browser, url, "Anna"), openPhone(browser, url, null), openPhone(browser, url, "Cleo"), openPhone(browser, url, "Dan")]);
  await anna.click("#start");
  await waitOrFail(game, "window.ugMics().players().some((p) => p.name === 'Anna' && p.connected)", "Anna's phone being a player by itself");
  check((await card(anna)) === null, "no card while no song is open");
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[0])})`);
  await waitOrFail(game, PANEL, "the overlay");
  await anna.click(".tabbar a[data-tab=songs]");
  check(!!(await cardShows(anna, /Sing this song/)), "the card shows on the Songs tab", await card(anna));
  await anna.click(JOIN);
  check(!!(await cardShows(anna, /you are the red gecko/)), "Anna joins", await card(anna));
  await shot(anna, "5-phone-joined");
  // Ben never started the microphone nor gave a name.
  await ben.click(JOIN);
  await ben.fill("#guest-name", "Ben");
  await ben.click("#sheet button[type=submit]");
  check(!!(await cardShows(ben, /you are the orange gecko/)), "joining asks for a name and turns the microphone on", await card(ben));
  await places(game, "Anna,Ben,Free", "the game shows both, and a place for its own player");
  await game.keyboard.press("1");
  check(!!(await waitFor(game, "/Starting in [45] s/.test(document.querySelector('.join-status').textContent)", 3000)), "phones that only browse do not count: everyone is in", await status(game));
  await game.keyboard.press("ArrowDown"); // stops the countdown
  // Five more players, who stay while the game sends its list of players again.
  await game.evaluate(`(async () => {
    const q = window.ugQueue, send = (window.__send = q.lineupPlayers.bind(q));
    const more = [1, 2, 3, 4, 5].map((i) => ({ mic_key: 'made-up:' + i, name: 'M' + i, connected: true }));
    q.lineupPlayers = (players) => send([...players, ...more]);
    await q.lineupPlayers(window.ugMics().players().map((p) => ({ mic_key: p.key, name: p.name, connected: p.connected })));
    for (const m of more) await q.join(q.view.lineup.id, m.mic_key, true);
  })()`);
  await cleo.click(JOIN);
  check(!!(await cardShows(cleo, /you are the orange gecko/)), "Cleo takes the last of nine places", await card(cleo));
  check(!!(await cardShows(dan, /All places taken/)) && (await dan.locator(JOIN).count()) === 0, "Dan sees that all places are taken", await card(dan));
  await cleo.click(JOIN);
  check(!!(await cardShows(dan, /Sing this song/)), "Cleo leaves: a place is free again", await card(dan));
  await game.evaluate(`(async () => {
    const q = window.ugQueue;
    for (let i = 1; i <= 5; i++) await q.join(q.view.lineup.id, 'made-up:' + i, false);
    delete q.lineupPlayers;
    await window.__send(window.ugMics().players().map((p) => ({ mic_key: p.key, name: p.name, connected: p.connected })));
  })()`);

  // A phone that drops out keeps its place and comes back to it.
  await ben.evaluate("window.__down = true; window.ugMic.drop()");
  check(!!(await waitFor(game, "document.querySelectorAll('.join-place.taken.offline').length === 1", 8000)), "Ben's connection drops: his place is kept", await names(game));
  await ben.evaluate("window.__down = false");
  check(!!(await waitFor(game, "document.querySelectorAll('.join-place.taken.offline').length === 0", 15_000)), "and he is back in it", await names(game));

  await game.keyboard.press("Enter");
  await waitOrFail(game, PLAYING, "the song playing", 30_000);
  const lanes = await game.evaluate("window.ugApp.current.players.map((p) => p.name).join()");
  check(lanes === "Anna,Ben,Player 1", "the lanes are who joined", lanes);
  const sings = await waitFor(ben, "/You sing as the orange gecko/.test(document.getElementById('now').textContent) && /orange gecko/.test(document.getElementById('seat').textContent)", 8000);
  check(!!sings && (await card(ben)) === null, "Ben's phone says who he sings as; the card is gone");
  await shot(ben, "6-phone-singing");
  await quitSong(game);

  console.log("\n# Active and inactive phones");
  const benOn = "window.ugMics().players().some((p) => p.name === 'Ben')";
  const benHeard = async () => {
    await sleep(600);
    return (await game.evaluate("performance.now() - (window.ugMics().live(window.ugMics().list().find((m) => m.label === 'Ben').key)?.lastFrameAt ?? 0)")) as number;
  };
  const capturing = () => ben.evaluate("window.__tracks.some((t) => t.readyState === 'live')");
  const switchShows = (on: boolean) => waitFor(ben, `document.getElementById('active').getAttribute('aria-checked') === '${on}'`, 5000);
  await ben.click(".tabbar a[data-tab=mic]");
  for (const [w, h] of [[390, 664], [360, 640]]) {
    await ben.setViewportSize({ width: w, height: h });
    const over = (await ben.evaluate("document.documentElement.scrollHeight - innerHeight")) as number;
    check(over <= 0, `the Microphone tab does not scroll (${w}x${h})`, over);
  }
  await shot(ben, "8-phone-active");
  check((await benHeard()) < 500 && (await capturing()) === true, "active: the game hears the phone");
  await ben.click("#active");
  check(!!(await waitFor(game, `!${benOn}`, 5000)), "switched off on the phone: no player in the game");
  const silent = await benHeard();
  check(silent > 400 && !(await capturing()), "the phone let go of its microphone and sends nothing", silent);
  await shot(ben, "9-phone-inactive");
  await ben.evaluate("window.ugMic.drop()");
  await sleep(2500);
  check(!!(await switchShows(false)) && !(await capturing()) && !(await game.evaluate(benOn)), "still off after a reconnect");
  await ben.click("#active");
  check(!!(await waitFor(game, benOn, 5000)) && (await benHeard()) < 500, "switched on again: a player, and heard");

  const bensGecko = "window.ugMics().players().find((p) => p.name === 'Ben').gecko.color";
  await ben.click("#seat-edit");
  await ben.click("#sheet .swatch[aria-label=Violet]");
  await ben.click("#sheet button[type=submit]");
  check(!!(await waitFor(game, `${bensGecko} === 'violet'`, 3000)), "a gecko changed on the phone changes in the game", await game.evaluate(bensGecko));
  await ben.evaluate("window.ugMic.drop()");
  await sleep(1500);
  check(!!(await waitFor(game, `${bensGecko} === 'violet'`, 5000)), "and stays after a reconnect");
  const inMenu = (on: boolean) => game.evaluate(`(() => { const b = window.ugMics().list().find((m) => m.label === 'Ben'); window.ugSettings.setPlayer(b.key, b.label, ${on}); })()`);
  await inMenu(false);
  check(!!(await switchShows(false)) && !(await capturing()), "switched off in the game: the phone stops too");
  await inMenu(true);
  check(!!(await switchShows(true)) && (await benHeard()) < 500, "and on again");
  await inMenu(false);
  await switchShows(false);
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(songs[1])})`);
  await cardShows(ben, /Sing this song/);
  await ben.click(JOIN);
  check(!!(await cardShows(ben, /you are the violet gecko/)) && !!(await game.evaluate(benOn)), "joining switches the phone on");
  const over = (await ben.evaluate("document.documentElement.scrollHeight - innerHeight")) as number;
  check(over <= 0, "it does not scroll with the card either (360x640)", over);
  await game.evaluate(SELECT);

  await game.evaluate("(() => { const s = window.ugSettings, p = window.ugMics().players(); s.setAlways(p.find((m) => m.name === 'Anna').key, 'Anna', true); window.ugApp.micSetup(() => {}); })()");
  await anna.click(".tabbar a[data-tab=mic]");
  check(!!(await waitFor(anna, "/You are the red gecko/.test(document.getElementById('seat').textContent)", 5000)), "who always sings sees their gecko before any song");
  await sleep(1500);
  await shot(game, "10-menu");
  await game.evaluate("(() => { const s = window.ugSettings, p = window.ugMics().players(); s.setAlways(p.find((m) => m.name === 'Anna').key, 'Anna', false); window.ugApp.show(window.ugApp.select); })()");
  if (duet) await duetParts(game, anna, duet);
  else console.log("SKIP  duet parts (no duet in this library)");
  await afterSleep(game, anna);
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
    const duet = (await game.evaluate("fetch('/api/v1/songs?duet=true&limit=60').then((r) => r.json()).then((r) => r.items.find((s) => s.playable)?.id ?? null)")) as string | null;
    // The phones' address, as the QR code card shows it.
    const url = await waitOrFail<string>(game, "[...document.querySelectorAll('.mics *')].map((e) => (e.children.length ? '' : e.textContent)).find((t) => /^https:.*\\/mic$/.test(t))", "the phones' address");
    await game.evaluate("window.ugMics().list().filter((m) => m.key.endsWith('#L')).forEach((m, i) => { window.ugSettings.setPlayer(m.key, m.label, true); window.ugSettings.updateMic(m.key, m.label, { name: `Player ${i + 1}` }); })");
    await game.evaluate(SELECT);
    await sleep(500);
    await byHand(game, songs);
    await fromTheQueue(game, songs);
    await byMouse(game, songs);
    browser = await chromium.launch({
      executablePath: findChromium(),
      headless: true,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--ignore-certificate-errors"],
    });
    await phones(game, browser, url.replace(/\/\/[^:/]+/, "//127.0.0.1"), songs, duet);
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
