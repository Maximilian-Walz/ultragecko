/**
 * README screenshots: drives the real app (server, game UI in Electron, phone page in a
 * headless Chromium) through a fixed set of scenes and saves them as optimised PNGs.
 *
 *   pnpm screenshots                       # demo library -> docs/screenshots/
 *   pnpm screenshots --library DIR [--out DIR] [--select Q] [--sing2 Q] [--sing4 Q] [--no-anim]
 *
 * Default library: testdata/generated/demo-library (made-up songs, generated with
 * scripts/gen-demo-library.py if missing). Any other library is a private run: its
 * pictures go to .data/screenshots-private/ (gitignored) by default and never into docs/
 * (refused), since real libraries carry commercial covers and videos. Libraries are only
 * read; settings, highscores and the queue live in a temporary data dir.
 *
 * Needs the built server (target/release or target/debug), web/app and web/mic builds and
 * the compiled shell: `pnpm screenshots` builds the UI parts first (see package.json).
 *
 * Singing is simulated: the fake capture device and a phone page deliver real mic frames
 * (their timing), and each frame's pitch is replaced in the page with the note the player
 * should sing at that song time, with per-player skill (missed notes, wrong notes, late
 * onsets). Scoring, display and results run unchanged on those frames. Nothing in the
 * app's source is changed for this; the substitution wraps `ugMics().dispatch`.
 *
 * The phone URL (mic setup QR code and text) advertises a made-up LAN address
 * (192.168.1.50), so no screenshot shows the machine's real address.
 *
 * Output (1920x1080 unless noted): song-select, mic-setup, settings, library, sing-2-players,
 * sing-title-card, sing-9-players, results-4-players, phone (three phone tabs side by side),
 * sing.gif (animated, ~7 s, unless --no-anim).
 */
import { _electron as electron, chromium, type Browser, type BrowserContext, type ElectronApplication, type Page } from "playwright-core";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { gameWindow, seedPlayer, setSingers } from "./lib.mts";

const require = createRequire(import.meta.url);
const SHELL_DIR = path.resolve(import.meta.dirname, "..");
const ROOT = path.resolve(SHELL_DIR, "..");
const DEMO = path.join(ROOT, "testdata/generated/demo-library");

function opt(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : def;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const library = path.resolve(opt("library", DEMO)!);
const demo = library === DEMO;
const out = path.resolve(opt("out", demo ? path.join(ROOT, "docs/screenshots") : path.join(ROOT, ".data/screenshots-private"))!);
if (!demo && (out + path.sep).startsWith(path.join(ROOT, "docs") + path.sep)) {
  console.error(`refusing to write screenshots of a non-demo library into docs/ (${out}): real libraries have commercial covers and videos`);
  process.exit(2);
}
const W = 1920;
const H = 1080;
/** Made-up LAN address shown in the phone URL and QR code. */
const FAKE_IP = "192.168.1.50";
/** Fraction of the title sign's strike animation to freeze for its screenshot. */
const STRIKE_AT = Number(opt("strike-at", "0.35"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => console.log(`[shots] ${s}`);

async function waitFor<T>(page: Page, fn: string, timeoutMs = 15_000): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await page.evaluate(fn);
      if (v) return v as T;
    } catch {
      // navigating
    }
    await sleep(100);
  }
  return null;
}

const raw = mkdtempSync(path.join(tmpdir(), "ug-shots-"));
const shotFiles: string[] = [];
async function shot(page: Page, name: string): Promise<void> {
  const file = path.join(raw, `${name}.png`);
  await page.screenshot({ path: file, scale: "css" });
  shotFiles.push(file);
  log(`captured ${name}`);
}

function findChromium(): string {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const base = path.join(homedir(), ".cache/ms-playwright");
  const dirs = existsSync(base) ? readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort() : [];
  for (const d of dirs.reverse()) {
    const exe = path.join(base, d, "chrome-linux64/chrome");
    if (existsSync(exe)) return exe;
  }
  throw new Error("no Chromium found; set CHROMIUM=/path/to/chrome");
}

function serverBin(): string {
  if (process.env.ULTRAGECKO_BIN) return process.env.ULTRAGECKO_BIN;
  const c = ["release", "debug"].map((p) => path.join(ROOT, "target", p, "ultragecko")).filter((f) => existsSync(f));
  if (!c.length) throw new Error("no server binary; run cargo build --release -p ultragecko-server");
  return c.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

interface Ready {
  http_url: string;
  phone_url: string;
}

/** Starts the server with a made-up advertised LAN address and a throwaway cert/data dir. */
async function startServer(work: string): Promise<{ info: Ready; child: ChildProcess }> {
  const child = spawn(
    serverBin(),
    ["serve", "--http-port", "0", "--https-port", "0", "--exit-on-stdin-close", "--advertise-ip", FAKE_IP,
      "--cert-dir", path.join(work, "certs"), "--data-dir", path.join(work, "data"), "--library", library,
      "--ui-dir", path.join(ROOT, "web/app/dist"), "--web-dir", path.join(ROOT, "web/mic/dist")],
    { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] },
  );
  const info = await new Promise<Ready>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server not ready in 60 s")), 60_000);
    readline.createInterface({ input: child.stdout! }).on("line", (l) => {
      if (l.startsWith("ULTRAGECKO_READY ")) {
        clearTimeout(t);
        resolve(JSON.parse(l.slice("ULTRAGECKO_READY ".length)) as Ready);
      }
    });
    child.once("exit", (c) => reject(new Error(`server exited (${c})`)));
  });
  return { info, child };
}

/** A soft hummed melody (stereo, different per channel) for the fake capture devices: live meters in mic setup. */
function humWav(file: string): void {
  const SR = 48_000;
  const secs = 40;
  const n = SR * secs;
  const ch = [new Float32Array(n), new Float32Array(n)];
  const tunes = [[60, 62, 64, 67, 64, 62], [67, 65, 64, 62, 64, 65]];
  for (let c = 0; c < 2; c++) {
    let t = 0.3 + c * 0.4;
    let k = 0;
    while (t < secs - 1) {
      const d = 0.45 + ((k * 7) % 5) * 0.1;
      const f0 = 440 * 2 ** ((tunes[c][k % 6] - 69) / 12);
      const a = Math.round(t * SR);
      let ph = 0;
      for (let i = 0; i < d * SR && a + i < n; i++) {
        const tt = i / SR;
        ph += (2 * Math.PI * f0 * 2 ** ((30 * Math.sin(2 * Math.PI * 5 * tt)) / 1200)) / SR;
        const env = Math.min(1, tt / 0.03, (d - tt) / 0.05);
        ch[c][a + i] += 0.25 * env * (0.6 * Math.sin(ph) + 0.25 * Math.sin(2 * ph) + 0.1 * Math.sin(3 * ph));
      }
      t += d + 0.12 + (k % 4 === 3 ? 0.6 : 0);
      k++;
    }
  }
  const buf = Buffer.alloc(44 + n * 4);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + n * 4, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, ch[c][i])) * 32767), 44 + i * 4 + c * 2);
  writeFileSync(file, buf);
}

/** Input devices as a desktop would list them (all backed by the fake stereo capture device). */
const DEVICES = [
  ["d1", "Wireless Mic Receiver Analog Stereo"],
  ["d2", "USB Audio CODEC Analog Stereo"],
  ["d3", "Built-in Audio Analog Stereo"],
  ["d4", "Monitor of Built-in Audio Analog Stereo"],
  ["d5", "USB Karaoke Receiver Analog Stereo"],
];
const MOCK_DEVICES = `(() => {
  const md = navigator.mediaDevices;
  if (!md) return;
  const devs = ${JSON.stringify(DEVICES)};
  md.enumerateDevices = async () => devs.map(([id, label]) => ({ deviceId: id, groupId: id, kind: 'audioinput', label, toJSON() { return this; } }));
  const gum = md.getUserMedia.bind(md);
  md.getUserMedia = (c) => { if (c && typeof c.audio === 'object') { const a = { ...c.audio }; delete a.deviceId; c = { ...c, audio: a }; } return gum(c); };
})()`;
const RX = (c: "L" | "R") => `local:${DEVICES[0][1]}#${c}`;
const USB = (c: "L" | "R") => `local:${DEVICES[1][1]}#${c}`;
const BUILTIN = (c: "L" | "R") => `local:${DEVICES[2][1]}#${c}`;
const USB2 = (c: "L" | "R") => `local:${DEVICES[4][1]}#${c}`;

/**
 * The simulated singers: while a song plays, frames of a player's mic carry the pitch of
 * the note that player should sing then, sung with `skill` (0..1). Deterministic per note.
 */
const SINGER = `(() => {
  const m = window.ugMics();
  if (m.__demoSinger) return true;
  const orig = m.dispatch.bind(m);
  window.__skill = window.__skill || {};
  const hash = (a, b) => { const x = Math.sin(a * 127.1 + b * 0.0311) * 43758.5453; return x - Math.floor(x); };
  const noteAt = (track, ms) => {
    for (const l of track.lines) {
      if (l.startMs > ms) break;
      if (l.endMs < ms) continue;
      for (const n of l.notes) if (n.startMs <= ms && ms < n.endMs) return n;
    }
    return null;
  };
  m.dispatch = (key, frames) => {
    const s = window.ugApp.current;
    if (s && s.engine && s.timeline && s.players && s.state === 'playing') {
      const p = s.players.find((p) => p.micKey === key);
      if (p) {
        const skill = window.__skill[p.slot] ?? 0.85;
        const track = s.timeline.tracks[p.track];
        frames = frames.map((f) => {
          const ms = s.engine.songMsAtCtx(f.refCtx);
          const n = ms === null ? null : noteAt(track, ms);
          if (!n || n.kind === 'freestyle') return { refCtx: f.refCtx, midi: null, level: 0.002 };
          const h = hash(p.slot + 1, n.startMs);
          const into = ms - n.startMs;
          const len = n.endMs - n.startMs;
          const late = 30 + (1 - skill) * 120 * hash(p.slot + 7, n.startMs);
          if (into < late || len - into < 35) return { refCtx: f.refCtx, midi: null, level: 0.003 };
          if (h > skill + 0.08) {
            // A miss: silent, or a confident wrong note.
            if (hash(p.slot + 3, n.startMs) < 0.4) return { refCtx: f.refCtx, midi: null, level: 0.003 };
            return { refCtx: f.refCtx, midi: n.pitch + 60 + (hash(p.slot + 5, n.startMs) < 0.5 ? -3 : 3) + 0.2 * Math.sin(ms / 40), level: 0.07 };
          }
          if (h > skill - 0.12 && into > len * 0.55) return { refCtx: f.refCtx, midi: null, level: 0.003 };
          const vib = 0.25 * Math.sin(ms / 30) * Math.min(1, into / 300);
          return { refCtx: f.refCtx, midi: n.pitch + 60 + vib + (hash(p.slot + 9, n.startMs) - 0.5) * 0.3, level: 0.05 + 0.03 * Math.sin(ms / 170) };
        });
      }
    }
    orig(key, frames);
  };
  m.__demoSinger = true;
  return true;
})()`;

type Slot = [name: string, mic: string | null, difficulty: string, skill: number];
async function setPlayers(page: Page, players: Slot[]): Promise<void> {
  await setSingers(page, players.map(([name, mic, difficulty]) => [name, mic, difficulty]));
  await page.evaluate((skills) => {
    (window as unknown as { __skill: Record<number, number> }).__skill = skills;
  }, players.map((p) => p[3]));
}

interface Song {
  id: string;
  title: string;
  artist: string;
  has_video: boolean;
  has_cover: boolean;
  playable: boolean;
  duet: boolean;
  notes_end_ms: number | null;
}

async function songs(page: Page): Promise<Song[]> {
  const all: Song[] = [];
  for (let off = 0; ; off += 500) {
    const p = (await page.evaluate(`fetch('/api/v1/songs?limit=500&offset=${off}').then(r => r.json())`)) as { total: number; items: Song[] };
    all.push(...p.items);
    if (all.length >= p.total || !p.items.length) break;
  }
  return all;
}

async function find(page: Page, q: string): Promise<Song> {
  const r = (await page.evaluate(`fetch('/api/v1/songs?q=${encodeURIComponent(q)}&limit=5').then(r => r.json())`)) as { items: Song[] };
  const s = r.items.find((x) => x.playable);
  if (!s) throw new Error(`no playable song for "${q}"`);
  return s;
}

/** Picks the songs for the scenes: by search for the demo library (or --select/--sing2/--sing4), else by what they have. */
async function pickSongs(page: Page): Promise<{ sing2: Song; sing4: Song }> {
  if (opt("sing2") || opt("sing4") || demo) {
    return { sing2: await find(page, opt("sing2", "Ultraviolet Summer")!), sing4: await find(page, opt("sing4", "Wall to Wall")!) };
  }
  const list = (await songs(page)).filter((s) => s.playable && s.has_cover && !s.duet);
  const withVideo = list.filter((s) => s.has_video);
  const pool = withVideo.length >= 2 ? withVideo : list;
  if (pool.length < 2) throw new Error("the library needs at least two playable songs with covers");
  // Deterministic, but not always the alphabetically first ones.
  const pick = (k: number) => pool[Math.floor(((k + 1) * pool.length) / 5) % pool.length];
  return { sing2: pick(0), sing4: pick(2) };
}

async function seedHighscores(page: Page, s: Song, entries: [string, number, string][]): Promise<void> {
  await page.evaluate(
    ([s, entries]) =>
      Promise.all(
        entries.map(([player, score, difficulty]) =>
          fetch("/api/v1/highscores", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              song_id: s.id, artist: s.artist, title: s.title,
              entries: [{ player, score, notes: Math.round(score * 0.82), golden: Math.round(score * 0.08), line_bonus: score - Math.round(score * 0.82) - Math.round(score * 0.08), difficulty, voice: null }],
            }),
          }),
        ),
      ),
    [s, entries] as const,
  );
}

const screenName = `[...(document.querySelector('#app > .screen')?.classList ?? [])].find((c) => c !== 'screen' && c !== 'entering')`;

/** Escape -> pause menu -> Quit. */
async function quitSong(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await sleep(300);
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await waitFor(page, `${screenName} === 'select'`, 10_000);
  await sleep(500);
}

async function songTime(page: Page): Promise<number> {
  return (await page.evaluate("window.ugApp.current.engine.songTimeMs()")) as number;
}

async function waitSongTime(page: Page, ms: number, timeoutMs = 240_000): Promise<void> {
  await waitFor(page, `window.ugApp.current?.engine && window.ugApp.current.engine.songTimeMs() >= ${ms}`, timeoutMs);
}

/** Lyrics are on screen at `ms`: picks a time inside a sung line, at least `afterMs` into the song. */
async function busyTime(page: Page, afterMs: number): Promise<number> {
  return (await page.evaluate(`(() => { const t = window.ugApp.current.timeline.tracks[0];
    for (const l of t.lines) if (l.startMs >= ${afterMs} && l.endMs - l.startMs > 2500) return l.startMs + (l.endMs - l.startMs) * 0.7;
    return ${afterMs}; })()`)) as number;
}

/** About 7 s of the sing screen through the CDP screencast, encoded to an animated GIF. */
async function animated(page: Page, file: string, seconds: number): Promise<void> {
  const dir = path.join(raw, "frames");
  mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames: { t: number; f: string }[] = [];
  cdp.on("Page.screencastFrame", (e: { data: string; sessionId: number; metadata: { timestamp: number } }) => {
    const f = path.join(dir, `${String(frames.length).padStart(5, "0")}.jpg`);
    writeFileSync(f, Buffer.from(e.data, "base64"));
    frames.push({ t: e.metadata.timestamp, f });
    void cdp.send("Page.screencastFrameAck", { sessionId: e.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
  await sleep(seconds * 1000);
  await cdp.send("Page.stopScreencast");
  await cdp.detach().catch(() => {});
  if (frames.length < 20) {
    log(`animated capture: only ${frames.length} frames, skipped`);
    return;
  }
  // Constant 15 fps from the timestamped frames (concat demuxer with durations).
  const list = frames.map((fr, i) => `file '${fr.f}'\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? fr.t + 1 / 30) - fr.t).toFixed(4)}`).join("\n");
  writeFileSync(path.join(dir, "list.txt"), `${list}\nfile '${frames[frames.length - 1].f}'\n`);
  // Largest size that stays under ~4 MB (a moving video background costs a lot of GIF bytes).
  for (const [w, fps] of [[880, 15], [800, 12], [720, 12], [640, 10]]) {
    const vf = `fps=${fps},scale=${w}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`;
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", path.join(dir, "list.txt"), "-vf", vf, "-loop", "0", file]);
    log(`animated: ${frames.length} frames -> ${w} px, ${fps} fps: ${(statSync(file).size / 1e6).toFixed(1)} MB`);
    if (statSync(file).size <= 4.2e6) break;
  }
}

async function phoneContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
}

/** The three phone tabs side by side on the game's night violet, with labels. */
async function composePhones(browser: Browser, files: string[], target: string): Promise<void> {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1075 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const fontDir = path.dirname(require.resolve("@fontsource/tilt-neon/package.json", { paths: [path.join(ROOT, "web/app")] }));
  const img = (f: string) => `data:image/png;base64,${readFileSync(f).toString("base64")}`;
  const labels = ["Microphone", "Songs", "Queue"];
  await page.setContent(`<!doctype html><html><head><style>
    @font-face { font-family: "Tilt Neon"; src: url(data:font/woff2;base64,${readFileSync(path.join(fontDir, "files/tilt-neon-latin-400-normal.woff2")).toString("base64")}) format("woff2"); }
    html, body { margin: 0; height: 100%; background: radial-gradient(70% 80% at 50% 40%, #1d1036, #0b0616 70%, #07040f); }
    .row { display: flex; gap: 70px; justify-content: center; padding-top: 40px; }
    figure { margin: 0; text-align: center; }
    img { width: 420px; border-radius: 34px; border: 3px solid rgba(210, 190, 255, 0.28); box-shadow: 0 0 40px rgba(157, 107, 255, 0.35); display: block; }
    figcaption { margin-top: 22px; font: 400 40px "Tilt Neon", sans-serif; color: #d2fdff; text-shadow: 0 0 6px #3ff2ff, 0 0 18px rgba(63, 242, 255, 0.6); }
  </style></head><body><div class="row">${files.map((f, i) => `<figure><img src="${img(f)}"><figcaption>${labels[i]}</figcaption></figure>`).join("")}</div></body></html>`);
  await page.evaluate("document.fonts.ready");
  await sleep(300);
  await page.screenshot({ path: target });
  shotFiles.push(target);
  await ctx.close();
}

async function main(): Promise<void> {
  if (demo && !existsSync(DEMO)) {
    log("generating the demo library (scripts/gen-demo-library.py)");
    execFileSync("python3", [path.join(ROOT, "scripts/gen-demo-library.py")], { stdio: "inherit" });
  }
  const work = mkdtempSync(path.join(tmpdir(), "ug-shots-work-"));
  seedPlayer(path.join(work, "data"));
  const wav = path.join(work, "hum.wav");
  humWav(wav);
  const { info, child } = await startServer(work);
  log(`server ${info.http_url}, phones ${info.phone_url}`);
  const phoneUrl = info.phone_url.replace(FAKE_IP, "127.0.0.1");
  let app: ElectronApplication | null = null;
  let browser: Browser | null = null;
  try {
    app = await electron.launch({
      executablePath: require("electron") as unknown as string,
      args: [SHELL_DIR, "--automation", `--server-url=${info.http_url}`, "--inactive", `--window-size=${W}x${H}`, "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--mute-audio"],
      cwd: SHELL_DIR,
      timeout: 60_000,
    });
    const page = await gameWindow(app);
    page.on("pageerror", (e) => log(`[page exception] ${e.message}`));
    await app.context().addInitScript(MOCK_DEVICES);
    // Exactly 1920x1080 of page content, whatever the window decorations take.
    const size = await app.evaluate(({ BrowserWindow }, [w, h]) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setContentSize(w, h);
      return win.getContentSize();
    }, [W, H] as const);
    await page.reload();
    await waitFor(page, "window.ugApp && window.ugMics && window.ugSettings", 60_000);
    await sleep(500);
    const inner = (await page.evaluate("[innerWidth, innerHeight]")) as number[];
    if (inner[0] !== W || inner[1] !== H) {
      log(`window content is ${inner.join("x")} (asked ${size.join("x")}); forcing the viewport`);
      await page.setViewportSize({ width: W, height: H });
    }
    await waitFor(page, "(document.querySelector('.song-count')?.textContent || '').match(/songs?$/)", 120_000);
    // Wait for the library scan to finish (count stable).
    let last = "";
    for (let i = 0; i < 120; i++) {
      const c = (await page.evaluate("document.querySelector('.song-count')?.textContent")) as string;
      if (c === last && i > 3) break;
      last = c;
      await sleep(1000);
    }
    await page.evaluate(`window.ugSettings.update({ effects: 'full', queueAutoAdvance: false, previewMuted: false })`);
    await page.evaluate(SINGER);
    const picks = await pickSongs(page);
    log(`songs: sing2 "${picks.sing2.artist} - ${picks.sing2.title}", sing4 "${picks.sing4.artist} - ${picks.sing4.title}"`);
    await seedHighscores(page, picks.sing4, [["Juno", 9120, "hard"], ["Felix", 7480, "medium"], ["Rosa", 6210, "medium"], ["Ada", 4350, "easy"]]);

    // Phones: Lina sings on hers (player 3), Omar only queues songs.
    browser = await chromium.launch({
      executablePath: findChromium(),
      headless: true,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--ignore-certificate-errors"],
    });
    const lina = await (await phoneContext(browser)).newPage();
    await lina.goto(phoneUrl);
    await lina.fill("#name", "Lina");
    await lina.click("#start");
    const linaKey = (await waitFor<string>(page, "window.ugMics().list().find(m => m.kind === 'phone' && m.connected && m.label === 'Lina')?.key", 20_000))!;
    if (!linaKey) throw new Error("Lina's phone did not connect");
    const omar = await (await phoneContext(browser)).newPage();
    await omar.goto(`${phoneUrl}#songs`);
    await sleep(800);
    // Queue: songs other than the ones sung, added from the phones (guest API).
    const all = (await songs(page)).filter((s) => s.playable && s.id !== picks.sing2.id && s.id !== picks.sing4.id);
    const queue: [Page, string, Song][] = [[lina, "Lina", all[3 % all.length]], [omar, "Omar", all[7 % all.length]], [lina, "Lina", all[11 % all.length]], [omar, "Omar", all[16 % all.length]]];
    for (const [ph, name, s] of queue) {
      const st = await ph.evaluate(
        ([id, name]) => fetch("/guest/v1/queue", { method: "POST", headers: { "Content-Type": "application/json", "X-Device-Id": localStorage.getItem("ultragecko.deviceId") ?? name }, body: JSON.stringify({ song_id: id, name }) }).then((r) => r.status),
        [s.id, name] as const,
      );
      if (st >= 300) log(`queue add ${s.title} by ${name}: HTTP ${st}`);
    }
    // A vote and a song request, for the phone's Queue tab.
    await omar.evaluate(async (flagged) => {
      const post = (url: string, body: unknown) => fetch(`/guest/v1/${url}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Device-Id": localStorage.getItem("ultragecko.deviceId") ?? "omar" }, body: JSON.stringify(body) });
      const view = (await (await fetch("/guest/v1/queue")).json()) as { entries: { id: number; added_by: string }[] };
      const e = view.entries.findLast((x) => x.added_by === "Lina");
      if (e) await post(`queue/${e.id}/vote`, {});
      await post("requests", { title: "Night Bus to Nowhere", artist: "The Commuters", note: "the live version", name: "Omar" });
      await post("requests", { title: "Paper Boats", artist: "Ada & the Harbour", name: "Omar" });
      await post("requests", { title: "Last Train Home", artist: "Neon Gardeners", note: "as a duet, please", name: "Omar" });
      await post("flags", { song_id: flagged, reason: "lyrics", note: "the second verse is missing", name: "Omar" });
    }, all[5 % all.length].id);

    // --- song select: second row, a song with highscores --------------------------------------
    await page.evaluate("window.ugApp.show(window.ugApp.select)");
    await sleep(500);
    await page.keyboard.press("Home");
    await sleep(300);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await sleep(400);
    const focused = (await page.evaluate("window.ugApp.select.focused()")) as Song;
    await seedHighscores(page, focused, [["Juno", 8840, "hard"], ["Rosa", 7310, "medium"], ["Felix", 5980, "medium"]]);
    // Re-focus so the details panel loads the new highscores.
    await page.keyboard.press("ArrowLeft");
    await sleep(600);
    await page.keyboard.press("ArrowRight");
    await waitFor(page, "document.querySelectorAll('.detail-scores li').length > 0", 8000);
    await waitFor(page, "document.querySelector('.queue-card')", 5000);
    await sleep(2500); // covers, preview fade-in, wordmark
    await shot(page, "song-select");

    // --- mic setup: four players, the phone among them ----------------------------------------
    await setPlayers(page, [["Nora", RX("L"), "medium", 0.95], ["Kai", RX("R"), "medium", 0.8], ["Lina", linaKey, "easy", 0.7], ["Theo", USB("L"), "medium", 0.5]]);
    await page.evaluate("window.ugApp.micSetup(() => window.ugApp.show(window.ugApp.select))");
    await waitFor(page, `${screenName} === 'mics' && document.querySelectorAll('.mic-row').length > 1`, 10_000);
    await sleep(3000);
    await shot(page, "mic-setup");
    await page.keyboard.press("Escape");
    await sleep(500);

    // --- settings -----------------------------------------------------------------------------
    await page.evaluate("window.ugApp.settings()");
    await sleep(1200);
    // Not the folder of whoever makes the pictures.
    await page.evaluate((dir) => {
      const w = document.createTreeWalker(document.querySelector(".settings")!, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) if (w.currentNode.textContent!.includes(dir)) w.currentNode.textContent = "/home/party/UltraStar";
    }, path.basename(library));
    await shot(page, "settings");

    // --- library overview: what guests asked for ------------------------------------------------
    await page.evaluate("[...document.querySelectorAll('.settings-row')].find((e) => e.querySelector('.settings-label').textContent === 'Library overview').click()");
    await waitFor(page, "document.querySelectorAll('.library-row').length >= 3 && ![...document.querySelectorAll('.library-count')].some((e) => e.textContent.includes('…'))", 8000);
    await sleep(800);
    await shot(page, "library");
    await page.evaluate("window.ugApp.show(window.ugApp.select)");
    await sleep(500);

    // --- two players, song with video ----------------------------------------------------------
    await setPlayers(page, [["Nora", RX("L"), "medium", 0.93], ["Kai", RX("R"), "medium", 0.78]]);
    await page.evaluate(`window.ugApp.sing(${JSON.stringify(picks.sing2.id)})`);
    await waitFor(page, "window.ugApp.current?.state === 'playing'", 60_000);
    const first2 = (await page.evaluate("window.ugApp.current.timeline.firstNoteMs")) as number;
    if (first2 - (await songTime(page)) > 10_000) {
      await page.keyboard.press("Enter"); // skip a long intro
      await sleep(500);
    }
    const t2 = await busyTime(page, first2 + 14_000);
    await waitSongTime(page, t2);
    await shot(page, "sing-2-players");
    if (!flag("no-anim")) await animated(page, path.join(raw, "sing.gif"), 7);
    await quitSong(page);

    // --- nine players ---------------------------------------------------------------------------
    await setPlayers(page, [
      ["Nora", RX("L"), "medium", 0.96], ["Kai", RX("R"), "medium", 0.8], ["Lina", linaKey, "easy", 0.66],
      ["Theo", USB("L"), "medium", 0.5], ["Mika", USB("R"), "hard", 0.85], ["Ada", BUILTIN("L"), "medium", 0.72],
      ["Jonas", BUILTIN("R"), "easy", 0.6], ["Rosa", USB2("L"), "medium", 0.9], ["Felix", USB2("R"), "medium", 0.4],
    ]);
    await page.evaluate(`window.ugApp.sing(${JSON.stringify(picks.sing4.id)})`);
    await waitFor(page, "window.ugApp.current?.state === 'playing'", 60_000);
    const first9 = (await page.evaluate("window.ugApp.current.timeline.firstNoteMs")) as number;
    await waitSongTime(page, await busyTime(page, first9 + 16_000));
    await shot(page, "sing-9-players");
    await quitSong(page);

    // --- four players: title card, phone, results ----------------------------------------------
    await setPlayers(page, [["Nora", RX("L"), "medium", 0.96], ["Kai", RX("R"), "medium", 0.8], ["Lina", linaKey, "easy", 0.66], ["Theo", USB("L"), "medium", 0.45]]);
    await page.evaluate(`window.ugApp.sing(${JSON.stringify(picks.sing4.id)})`);
    const anim = await waitFor<boolean>(page, `(() => { const a = document.querySelector('.title-card .title-name')?.getAnimations?.() ?? []; return a.length > 0; })()`, 30_000);
    if (anim) {
      await page.evaluate(`(() => { for (const a of document.querySelector('.title-card .title-name').getAnimations()) {
        const t = a.effect.getTiming(); a.pause(); a.currentTime = t.delay + ${STRIKE_AT} * t.duration; } })()`);
      await waitFor(page, "document.querySelector('.title-card img')?.complete", 3000);
      await sleep(400);
      await shot(page, "sing-title-card");
      await page.evaluate("for (const a of document.querySelector('.title-card .title-name')?.getAnimations() ?? []) a.play()");
    } else log("title card: no strike animation found, skipped");
    await waitFor(page, "window.ugApp.current?.state === 'playing'", 60_000);
    const first4 = (await page.evaluate("window.ugApp.current.timeline.firstNoteMs")) as number;
    const t4 = await busyTime(page, first4 + 16_000);
    await waitSongTime(page, t4);
    // Lina's phone while she sings: the three tabs.
    const phoneShots: string[] = [];
    for (const tab of ["mic", "songs", "queue"] as const) {
      await lina.click(`.tabbar a[data-tab="${tab}"]`);
      if (tab === "songs") await lina.waitForSelector("li.song", { timeout: 10_000 }).catch(() => {});
      await sleep(1500);
      const f = path.join(raw, `phone-${tab}.png`);
      await lina.screenshot({ path: f });
      phoneShots.push(f);
    }
    await lina.click(`.tabbar a[data-tab="mic"]`);
    if (demo) {
      await waitFor(page, `${screenName} === 'results'`, 240_000);
    } else {
      // Real songs are long: finish early from the pause menu's code path.
      await sleep(20_000);
      await page.evaluate("window.ugApp.current.finish(true, true)");
      await waitFor(page, `${screenName} === 'results'`, 10_000);
    }
    await waitFor(page, "window.ugApp.current.saved", 10_000);
    await sleep(6500); // the race, the reveal, the crown
    await shot(page, "results-4-players");

    await composePhones(browser, phoneShots, path.join(raw, "phone.png"));
  } finally {
    await browser?.close().catch(() => {});
    await app?.close().catch(() => {});
    child.kill("SIGTERM");
    rmSync(work, { recursive: true, force: true });
  }

  // Optimise into the output folder.
  mkdirSync(out, { recursive: true });
  const pngs = shotFiles.filter((f) => f.endsWith(".png") && !path.basename(f).startsWith("phone-"));
  execFileSync("python3", [path.join(ROOT, "scripts/optimize-png.py"), out, ...pngs], { stdio: "inherit" });
  const gif = path.join(raw, "sing.gif");
  if (existsSync(gif)) writeFileSync(path.join(out, "sing.gif"), readFileSync(gif));
  rmSync(raw, { recursive: true, force: true });
  log(`done: ${out}`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
