/**
 * Frame-time measurement of the sing screen with four players: the real app (shown,
 * unfocused window), Chromium's fake capture device as the mics (so the lanes' live mic
 * indicators run), and a synthetic perfect singer fed straight into each player's pitch
 * source, so every hit bar, golden note, line rating and effect is drawn.
 *
 *   node e2e/sing-perf.mts --library DIR [--song "misty mountains"] [--seconds 40]
 *       [--size 1920x1080] [--effects full|subtle|off] [--pitch-dot on|off] [--shot FILE]
 *
 * Prints frame-interval and draw-time percentiles (ms). Needs the built server, UI and
 * shell (see README).
 */
import { _electron as electron } from "playwright-core";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { gameWindow } from "./lib.mts";

const require = createRequire(import.meta.url);
const SHELL_DIR = path.resolve(import.meta.dirname, "..");

function opt(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const library = opt("library");
if (!library) {
  console.error("usage: node e2e/sing-perf.mts --library DIR [--song Q] [--seconds N] [--size WxH] [--effects full|subtle|off] [--pitch-dot on|off]");
  process.exit(2);
}
const SONG_Q = opt("song", "misty mountains")!;
const SECONDS = Number(opt("seconds", "40"));
const size = opt("size", "1920x1080")!;
const effects = opt("effects", "full")!;
const pitchDot = opt("pitch-dot", "on") !== "off";
const shotFile = opt("shot");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pct(xs: number[]): string {
  const s = [...xs].sort((a, b) => a - b);
  const p = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))].toFixed(2);
  return `n=${s.length} p50 ${p(0.5)} p95 ${p(0.95)} p99 ${p(0.99)} max ${s[s.length - 1].toFixed(2)}`;
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ug-perf-data-"));
  const app = await electron.launch({
    executablePath: require("electron") as unknown as string,
    args: [SHELL_DIR, "--automation", "--library", path.resolve(library!), "--data-dir", dataDir, "--inactive", `--window-size=${size}`, "--use-fake-device-for-media-stream", "--mute-audio"],
    cwd: SHELL_DIR,
    timeout: 60_000,
  });
  try {
    const page = await gameWindow(app);
    page.on("pageerror", (e) => console.log(`[page exception] ${e.message}`));
    const end = Date.now() + 90_000;
    let song: { id: string } | null = null;
    while (!song && Date.now() < end) {
      song = (await page
        .evaluate(
          `window.ugApp ? fetch('/api/v1/songs?q=${encodeURIComponent(SONG_Q)}&limit=1').then(r => r.json()).then(j => j.items?.[0]?.playable ? j.items[0] : null) : null`,
        )
        .catch(() => null)) as { id: string } | null;
      if (!song) await sleep(300);
    }
    if (!song) throw new Error(`song "${SONG_Q}" not found`);
    const L = "local:Fake Default Audio Input#L";
    const R = "local:Fake Default Audio Input#R";
    await page.evaluate(
      async ([L, R, effects, pitchDot]) => {
        const w = window as any;
        await w.ugMics().openAll();
        w.ugSettings.update({ players: 4, micsConfigured: true, effects, pitchDot });
        [["Ann", L], ["Ben", R], ["Cleo", L], ["Dan", R]].forEach(([name, mic], i) =>
          w.ugSettings.updateSlot(i, { name, mic, difficulty: "medium" }),
        );
        await w.ugMics().openAssigned();
      },
      [L, R, effects, pitchDot] as const,
    );
    await page.evaluate(`window.ugApp.sing(${JSON.stringify(song.id)})`);
    const ok = await (async () => {
      const e = Date.now() + 60_000;
      while (Date.now() < e) {
        if (await page.evaluate("window.ugApp.current?.state === 'playing'")) return true;
        await sleep(100);
      }
      return false;
    })();
    if (!ok) throw new Error("song did not start");
    // A perfect singer per player (player 2 a semitone sharp, so misses are drawn too),
    // fed straight into the scorers; frame timing is recorded from the screen's frame hook.
    await page.evaluate(() => {
      const s = (window as any).ugApp.current;
      s.players.forEach((p: any, i: number) => {
        const notes = s.timeline.tracks[p.track].lines.flatMap((l: any) => l.notes);
        let last = s.engine.songTimeMs();
        let k = 0;
        // The playhead's pitch dot follows the same singer (a fresh one: the mic's keeps its subscription).
        const live = p.livePitch ? new p.livePitch.constructor(80) : null;
        p.livePitch = live;
        p.pitchSource = {
          drain() {
            const now = s.engine.songTimeMs();
            const out = [];
            for (let t = last + 10; t <= now; t += 10) {
              while (k < notes.length && notes[k].endMs <= t) k++;
              const n = notes[k] && notes[k].startMs <= t ? notes[k] : null;
              out.push({ songMs: t, midi: n ? n.pitch + 60 + (i === 1 ? 1 : 0) : null, level: n ? 0.1 : 0.0005 });
              live?.push(n ? n.pitch + 60 + (i === 1 ? 1 : 0) : null, n ? 0.1 : 0.0005, performance.now());
            }
            last = Math.max(last, now);
            return out;
          },
        };
      });
      const rec = { dt: [] as number[], draw: [] as number[] };
      (window as any).__perf = rec;
      s.onFrame = (_now: number, dt: number) => {
        if (dt > 0) rec.dt.push(dt);
        if (s.renderer) rec.draw.push(s.renderer.lastDrawMs);
      };
    });
    await sleep(Math.min(SECONDS, 25) * 1000);
    if (shotFile) await page.screenshot({ path: shotFile });
    if (SECONDS > 25) await sleep((SECONDS - 25) * 1000);
    const rec = (await page.evaluate("window.__perf")) as { dt: number[]; draw: number[] };
    const scores = await page.evaluate("window.ugApp.current.players.map((p) => p.score)");
    console.log(`size ${size}, effects ${effects}, pitch dot ${pitchDot ? "on" : "off"}, ${SECONDS} s, scores ${JSON.stringify(scores)}`);
    console.log(`frame interval (ms): ${pct(rec.dt)}`);
    console.log(`  frames > 17.5 ms: ${rec.dt.filter((d) => d > 17.5).length}, > 25 ms: ${rec.dt.filter((d) => d > 25).length}`);
    console.log(`canvas draw (ms):    ${pct(rec.draw)}`);
  } finally {
    await app.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
