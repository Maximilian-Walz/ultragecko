/**
 * A full room: ten simulated phones (pitch frames over the real TLS WebSocket, with the
 * uneven delivery of a busy Wi-Fi) and up to nine singers in the real game.
 *
 *   node e2e/party-e2e.mts [--library DIR] [--shots DIR] [--looks]
 *
 * Checks: every phone is a player and shows its connection; nine sing one song with a lane
 * each, smoothly and without lost frames; a beat is confirmed soon after it was sung; what
 * arrives late still counts. `--looks`: also pictures of 2 to 9 singers, a duet, the results
 * and the microphone screen at 1920x1080, for looking at them.
 *
 * Each message is delayed by 5-35 ms, and every few seconds a phone's connection stalls for
 * 120-350 ms, after which everything comes at once and in order, as with TCP over Wi-Fi.
 */
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, closeApp, failureCount, flag, gameLaunch, gameWindow, library, opt, ROOT, seedPlayer, setSingers, sleep, waitFor, waitOrFail } from "./lib.mts";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // the server's self-signed certificate
const lib = library();
const shots = path.resolve(opt("shots", path.join(ROOT, "testdata/generated/party-e2e-shots"))!);
mkdirSync(shots, { recursive: true });
const NAMES = ["Mira", "Jonas", "Lea", "Felix", "Maximilian", "Ivy", "Sam", "Charlotte", "Ben", "Anna"];
const COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "violet", "pink", "cyan", "lime"];
const id = (i: number) => `party${String(i).padStart(20, "0")}`;
const key = (i: number) => `phone:${id(i)}`;

const shot = (page: Page, name: string) => page.screenshot({ path: path.join(shots, `${name}.png`) });

interface FakePhone {
  sent: number;
  stop(): void;
}

function phone(url: string, i: number): Promise<FakePhone> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const ph: FakePhone = { sent: 0, stop: () => {} };
    ws.onerror = () => reject(new Error(`phone ${i}: socket error`));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.type !== "welcome") return;
      const offset = m.host_time_ms - performance.now();
      ws.send(JSON.stringify({ type: "hello", name: NAMES[i], user_agent: "party", sample_rate: 48000, device_id: id(i), gecko: { color: COLORS[i], pattern: "dots", patternColor: "#ffffff", crest: false } }));
      /** Nothing arrives before this; messages keep their order. */
      let free = 0;
      let due = performance.now() + 10;
      const queue: { at: number; text: string }[] = [];
      const timer = setInterval(() => {
        while (queue.length && queue[0].at <= performance.now()) ws.send(queue.shift()!.text);
        // Every 20 ms on average, as the phone's timer (Node's own is late under load).
        for (; due <= performance.now(); due += 20) {
          const at = due + offset;
          const frames = [-15, -5].map((d) => ({ t_host_ms: at + d - 25, midi: 60 + i, level: 0.05 }));
          ph.sent += frames.length;
          if (Math.random() < 1 / 200) free = Math.max(free, performance.now() + 120 + Math.random() * 230);
          free = Math.max(free, performance.now() + 5 + Math.random() * 30);
          queue.push({ at: free, text: JSON.stringify({ type: "frames", frames }) });
        }
      }, 4);
      const ping = setInterval(() => ws.send(JSON.stringify({ type: "ping", id: 1, t0: performance.now() })), 5000);
      ph.stop = () => {
        clearInterval(timer);
        clearInterval(ping);
        ws.close();
      };
      resolve(ph);
    };
  });
}

/**
 * In the page: every phone sings its player's notes (the frames keep their times), slightly
 * sharp or flat and with some notes missed; counts frames; measures how long after it was
 * sung a beat is decided.
 */
const SINGERS = `(() => {
  const m = window.ugMics(), orig = m.dispatch.bind(m);
  window.__got = 0;
  const noteAt = (track, ms) => { for (const l of track.lines) if (l.startMs <= ms && ms <= l.endMs) for (const n of l.notes) if (n.startMs <= ms && ms < n.endMs) return n; return null; };
  m.dispatch = (key, frames) => {
    if (key.startsWith('phone:')) window.__got += frames.length;
    const e = window.ugApp.current?.engine, j = (window.__jumps ??= []), last = (window.__last ??= {});
    for (const f of frames) { if (last[key] && Math.abs(f.refCtx - last[key] - 0.01) > 0.03) j.push([key.slice(-1), Math.round((f.refCtx - last[key]) * 1000), frames.length]); last[key] = f.refCtx; }
    const s = window.ugApp.current, p = s?.state === 'playing' && s.players?.find((p) => p.micKey === key);
    if (p) frames = frames.map((f) => {
      const ms = s.engine.songMsAtCtx(f.refCtx), n = ms === null ? null : noteAt(s.timeline.tracks[p.track], ms);
      if (!n || n.kind === 'freestyle') return { ...f, midi: null, level: 0.001 };
      const miss = window.__perfect ? 0 : (Math.sin(n.startMs * 12.9 + p.slot * 78.2) + 1) / 2;
      return { ...f, midi: n.pitch + 60 + (miss > 0.9 ? 3 : 0.3 * Math.sin(ms / 90 + p.slot)), level: 0.05 };
    });
    orig(key, frames);
  };
})()`;

async function play(game: Page, song: string, singers: number, cents?: number): Promise<void> {
  await setSingers(game, NAMES.slice(0, singers).map((n, i) => [n, key(i), ["easy", "medium", "hard"][i % 3]] as const));
  if (cents) await game.evaluate(`window.__sing && (window.ugApp.sing = (id, o = {}) => window.__sing(id, { singers: ${JSON.stringify(NAMES.slice(0, singers).map((name, slot) => ({ slot, key: key(slot), name, difficulty: "medium", cents })))}, ...o }))`);
  await game.evaluate(`window.ugApp.sing(${JSON.stringify(song)})`);
  await waitOrFail(game, "window.ugApp.current?.state === 'playing' || !!document.querySelector('.parts-panel')", "the song playing", 30_000);
  if (await game.evaluate("!!document.querySelector('.parts-panel')")) {
    await shot(game, `parts-${singers}`);
    await game.keyboard.press("Enter");
    await waitOrFail(game, "window.ugApp.current?.state === 'playing'", "the duet playing", 30_000);
  }
}

/** Jumps to where notes are on screen and lets it play on. */
async function toLine(game: Page, line: number): Promise<void> {
  await game.evaluate(`(() => { const s = window.ugApp.current; s.engine.seek(s.timeline.tracks[0].lines[${line}].startMs - 1200); })()`);
}
const leave = (game: Page) => game.evaluate("window.ugApp.show(window.ugApp.select)");

async function room(game: Page, song: string, phones: FakePhone[]): Promise<void> {
  console.log("\n# Nine singers on ten phones");
  await game.evaluate("window.__perfect = true");
  await play(game, song, 9);
  await toLine(game, 0); // not through a long intro: nobody would score
  await game.evaluate(`(() => {
    const s = window.ugApp.current; window.__gaps = []; window.__draw = []; window.__wait = [];
    let last = performance.now();
    const tick = (now) => {
      if (window.ugApp.current !== s) return;
      window.__gaps.push(now - last); last = now;
      window.__draw.push(s.renderer.lastDrawMs);
      s.scoring.forEach((sc) => sc && window.__wait.push(s.renderer.lastT - sc.scorer.decidedUntilMs));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })()`);
  await sleep(1000); // what piled up while the song loaded
  const got0 = (await game.evaluate("window.__got")) as number;
  const sent0 = phones.reduce((a, p) => a + p.sent, 0);
  await sleep(20_000);
  const got = ((await game.evaluate("window.__got")) as number) - got0;
  const sent = phones.reduce((a, p) => a + p.sent, 0) - sent0;
  const r = (await game.evaluate(`(() => {
    const q = (a, p) => [...a].sort((x, y) => x - y)[Math.floor(a.length * p)];
    const s = window.ugApp.current;
    return { frames: __gaps.length, gap95: q(__gaps, 0.95), gap99: q(__gaps, 0.99), draw50: q(__draw, 0.5), draw95: q(__draw, 0.95), wait50: q(__wait, 0.5), wait95: q(__wait, 0.95),
      scores: s.players.map((p) => p.score), late: s.scoring.map((x) => x?.scorer.summary?.().frames.too_late ?? null), lanes: s.players.length };
  })()`)) as { frames: number; gap95: number; gap99: number; draw50: number; draw95: number; wait50: number; wait95: number; scores: number[]; late: (number | null)[]; lanes: number };
  console.log(`  ${JSON.stringify(r)}; ${got} of ${sent} pitch frames`);
  check(r.lanes === 9, "nine lanes", r.lanes);
  // Some are on their way at either end.
  check(Math.abs(got - sent) < sent * 0.02, "every pitch frame of ten phones arrives", `${got} of ${sent}`);
  check(r.draw95 < 8, "drawing nine lanes leaves time in a 60 Hz frame", `${r.draw95.toFixed(1)} ms`);
  // ~90 ms on the simulated Wi-Fi, 30 ms audio output, 60 ms MAX_LATENESS_MS and up to a beat (134 ms).
  check(r.wait50 < 350, "a beat is confirmed within 0.35 s", `${r.wait50.toFixed(0)} ms`);
  check(Math.min(...r.scores) > 0.9 * Math.max(...r.scores), "stalls cost no points: everybody sings the same", r.scores.join());
  console.log('  clock jumps (phone, ms, batch):', JSON.stringify(await game.evaluate('window.__jumps.slice(0, 30)')), await game.evaluate('window.__jumps.length'));
  await shot(game, "sing-9");
  await leave(game);
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ug-party-e2e-"));
  let app: ElectronApplication | null = null;
  let phones: FakePhone[] = [];
  try {
    seedPlayer(dataDir);
    app = await electron.launch({
      ...gameLaunch(["--automation", "--library", lib.dir, "--data-dir", dataDir, "--inactive", "--window-size=1920x1080", "--use-fake-device-for-media-stream"]),
      timeout: 60_000,
    });
    const game = await gameWindow(app);
    game.on("pageerror", (e) => check(false, "no exception in the game", e.message));
    await waitOrFail(game, "window.ugMics?.().phones.phoneUrl && window.ugMics().phones.clock.current", "the phones' address", 30_000);
    const url = (await game.evaluate("window.ugMics().phones.phoneUrl")) as string;
    const port = new URL(url).port;
    const songs = await waitOrFail<{ id: string; duet: boolean }[]>(
      game,
      "fetch('/api/v1/scan').then((r) => r.json()).then((s) => !s.running && fetch('/api/v1/songs?limit=60').then((r) => r.json()).then((r) => { const l = r.items.filter((s) => s.playable).map((s) => ({ id: s.id, duet: s.duet })); return l.length ? l : null; }))",
      "songs",
      120_000,
    );
    const solo = songs.find((s) => !s.duet)!.id;
    const duet = songs.find((s) => s.duet)?.id;
    phones = await Promise.all(NAMES.map((_, i) => phone(`wss://127.0.0.1:${port}/ws/mic`, i)));
    check(!!(await waitFor(game, "window.ugMics().players().filter((p) => p.kind === 'phone' && p.connected).length === 10", 5000)), "ten phones are ten players");
    await game.evaluate(SINGERS);

    await game.evaluate("window.ugApp.micSetup(() => window.ugApp.show(window.ugApp.select))");
    await sleep(6000); // what piled up while the app started
    await waitFor(game, "[...document.querySelectorAll('.mic-link')].every((e) => e.textContent)", 10_000);
    const links = (await game.evaluate("[...document.querySelectorAll('.mic-link')].map((e) => e.textContent)")) as string[];
    check(links.length === 10 && links.every((l) => /Wi-Fi · \d+ ms/.test(l)), "each shows its connection", links.join(" | "));
    await shot(game, "mics-10");
    if (flag("looks")) {
      await game.evaluate("window.ugSettings.update({ preciseDifficulty: true })");
      await game.evaluate("(() => { const p = window.ugMics().players(); p.slice(1, 5).forEach((m, i) => { window.ugSettings.updateMic(m.key, m.name, { cents: 25 + i * 50 }); window.ugSettings.setAlways(m.key, m.name, true); }); })()");
      await sleep(300);
      await shot(game, "mics-10-precise");
      await game.evaluate("window.ugSettings.update({ preciseDifficulty: false })");
    }
    await leave(game);
    await room(game, solo, phones);

    if (flag("looks")) {
      await game.evaluate("window.__perfect = false");
      for (const n of [2, 4, 5, 6, 8, 9]) {
        await play(game, solo, n, n === 6 ? 75 : undefined);
        await toLine(game, 3);
        await sleep(3200);
        await shot(game, `look-${n}`);
        if (n === 6 || n === 9 || n === 4) {
          await game.evaluate("window.ugApp.current.finish(true, true)");
          if (await waitFor(game, "!!document.querySelector('.results')", 4000)) {
            await sleep(6000);
            await shot(game, `results-${n}`);
          }
        }
        await leave(game);
      }
      if (duet) {
        for (const n of [4, 9]) {
          await play(game, duet, n);
          await toLine(game, 3);
          await sleep(3000);
          await shot(game, `duet-${n}`);
          await leave(game);
        }
      }
    }
  } catch (e) {
    check(false, "the test runs through", e instanceof Error ? (e.stack ?? e.message) : String(e));
  } finally {
    for (const p of phones) p.stop();
    if (app) await closeApp(app);
    rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(failureCount() ? `\n${failureCount()} check(s) failed` : "\nAll checks passed");
}

await main();
