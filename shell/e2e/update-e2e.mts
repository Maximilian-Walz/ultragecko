/**
 * End-to-end test of the automatic update (shell/src/updates.ts, update-install.ts): a packaged
 * AppImage replaces itself by a newer one from a local stand-in for GitHub. Linux only.
 *
 *   node scripts/package-app.mts --linux AppImage
 *   node scripts/package-app.mts --linux AppImage -c.extraMetadata.version=99.0.0 -c.directories.output=/tmp/ug-new
 *   node shell/e2e/update-e2e.mts --app shell/release/ultragecko-X.Y.Z-x86_64.AppImage --new /tmp/ug-new [--ozone headless] [--only 1–4]
 *
 * Works on a copy in a temporary directory (with its own data and cache), in parts that run
 * side by side (the second one first, alone):
 *  1. Downloads, says so, and installs on quitting: the file is the new one, the next start runs it.
 *  2. "Restart": the new version starts by itself with the same options.
 *  3. While somebody sings nothing is downloaded, and a running download stops.
 *  4. Only tell me: nothing is downloaded or replaced. 5. A damaged file is refused, a release
 *     without update files (0.5.0 and older) gives the link; the game stays as it was.
 */
import { _electron as electron, type ElectronApplication, type Page } from "playwright-core";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { check, closeApp, failureCount, gameWindow, library, opt, seedPlayer, sleep, until, waitFor } from "./lib.mts";

const [oldApp, newDir] = [opt("app"), opt("new")];
if (!oldApp || !newDir || process.platform !== "linux") {
  console.error("usage (Linux): node e2e/update-e2e.mts --app OLD.AppImage --new DIR [--ozone headless]");
  process.exit(2);
}
const newName = readdirSync(newDir).find((f) => f.endsWith(".AppImage"))!;
const newVersion = /^version: (.+)$/m.exec(readFileSync(path.join(newDir, "latest-linux.yml"), "utf8"))![1];
const hash = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const [oldHash, newHash] = [hash(oldApp), hash(path.join(newDir, newName))];
const lib = library().dir;
const work = mkdtempSync(path.join(tmpdir(), "ug-update-e2e-"));

interface Feed {
  env: Record<string, string>;
  /** Paths asked for, in order. */
  asked: string[];
  headers: http.IncomingHttpHeaders[];
  close(): void;
}

/** GitHub's releases list and the files of the new release. */
async function feed(kind: "good" | "slow" | "damaged" | "without" = "good"): Promise<Feed> {
  const asked: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    const name = path.basename(new URL(req.url!, "http://x").pathname);
    asked.push(name);
    headers.push(req.headers);
    if (name === "releases") return void res.end(JSON.stringify([{ tag_name: `v${newVersion}`, draft: false, prerelease: true }]));
    const file = path.join(newDir!, name);
    if (kind === "without" || ![newName, "latest-linux.yml"].includes(name)) return void res.writeHead(404).end();
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    const size = statSync(file).size;
    const [start, end] = range ? [Number(range[1]), Number(range[2])] : [0, size - 1];
    res.writeHead(range ? 206 : 200, { "Content-Length": end - start + 1, ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}) });
    const body = createReadStream(file, { start, end });
    if (name !== newName || kind === "good") return void body.pipe(res);
    body.on("data", (chunk) => {
      if (kind === "damaged") (chunk as Buffer)[0] ^= 1;
      res.write(chunk);
      if (kind === "slow") {
        body.pause();
        setTimeout(() => body.resume(), 20);
      }
    });
    body.on("end", () => res.end());
    res.on("close", () => body.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    env: { ULTRAGECKO_TEST_UPDATE_API: `${base}/releases`, ULTRAGECKO_TEST_UPDATE_FEED: `${base}/files` },
    asked,
    headers,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

interface Install {
  dir: string;
  app: string;
  data: string;
  start(f: Feed): Promise<{ handle: ElectronApplication; page: Page }>;
  /** Started as a person does, without Playwright. */
  spawn(f: Feed, more: string[]): ChildProcess;
}

let starting: Promise<unknown> = Promise.resolve();

/** A copy of the old version with its own data and cache; the name as somebody may have changed it. */
function install(name: string, updates = "auto"): Install {
  const dir = path.join(work, name);
  const data = path.join(dir, "data");
  const games = path.join(dir, "My games");
  mkdirSync(games, { recursive: true });
  const app = path.join(games, "ultragecko.AppImage");
  copyFileSync(oldApp!, app);
  chmodSync(app, 0o755);
  seedPlayer(data);
  const settings = path.join(data, "settings.json");
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), updates }));
  const ozone = opt("ozone");
  const args = ["--automation", "--library", lib, "--data-dir", data, "--inactive", "--use-fake-device-for-media-stream"];
  if (ozone) args.push(`--ozone-platform=${ozone}`, "--disable-accelerated-video-decode");
  const env = (f: Feed) => ({ ...process.env, ...f.env, XDG_CACHE_HOME: path.join(dir, "cache") }) as Record<string, string>;
  return {
    dir,
    app,
    data,
    spawn(f, more) {
      return spawn(app, [...args, ...more], { cwd: dir, env: env(f) });
    },
    async start(f) {
      // One after the other: games starting at the same moment pick the same port for the phones.
      const launched = starting.then(async () => {
        const handle = await electron.launch({ executablePath: app, args, cwd: dir, env: env(f), timeout: 60_000 });
        return { handle, page: await gameWindow(handle) };
      });
      starting = launched.catch(() => {});
      return launched;
    },
  };
}

const note = `(() => { const n = document.querySelector('.select-foot .update-note'); return n && !n.hidden ? n.textContent : null; })()`;
const isNote = (re: RegExp) => `(() => { const t = ${note}; return t && ${re}.test(t) ? t : null; })()`;
const READY = /^Restart to update to/;
const AVAILABLE = /^Update available/;
const DOWNLOADING = /^Downloading .* [1-9]\d* %$/;
const files = (i: Install) => readdirSync(path.dirname(i.app)).join();
const unchanged = (i: Install) => hash(i.app) === oldHash && files(i) === "ultragecko.AppImage";

async function installsOnQuit(): Promise<void> {
  const i = install("quit");
  const f = await feed();
  const a = await i.start(f);
  const text = await waitFor<string>(a.page, isNote(READY), 60_000);
  check(!!text, "1: downloaded; the note offers the restart", text);
  check(hash(i.app) === oldHash, "1: nothing is replaced while the game runs");
  const ids = f.headers.filter((h) => h.cookie || h.authorization || h["user-agent"] !== "ultragecko-update-check" || (h["x-user-staging-id"] ?? "none") !== "none");
  check(ids.length === 0, "1: no request carries an id", ids[0]);
  await closeApp(a.handle, 20_000);
  check(hash(i.app) === newHash && files(i) === "ultragecko.AppImage", "1: after quitting the same file is the new version", files(i));
  const b = await i.start(f);
  const version = await b.handle.evaluate(({ app }) => app.getVersion());
  check(version === newVersion, "1: the next start runs it", version);
  await waitFor(b.page, "window.ugApp?.select.list?.total", 30_000);
  await sleep(1000);
  check((await b.page.evaluate(note)) === null, "1: and has nothing to update");
  await closeApp(b.handle, 20_000);
  f.close();
}

/** Processes whose command line names this data directory. */
function processes(data: string): number[] {
  try {
    return execFileSync("pgrep", ["-f", "--", data], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

/** Evaluates in the page of a game started with --remote-debugging-port (no Playwright). */
async function inPage(port: number, js: string): Promise<unknown> {
  const pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  const ws = new WebSocket(pages.find((p) => p.type === "page")!.webSocketDebuggerUrl);
  try {
    await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
    const answer = new Promise<string>((ok) => (ws.onmessage = (m) => ok(String(m.data))));
    ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: js, returnByValue: true } }));
    return (JSON.parse(await answer) as { result?: { result?: { value?: unknown } } }).result?.result?.value;
  } finally {
    ws.close();
  }
}

/** Without Playwright: its debugger keeps the old game from ending, and it ends what the game started. */
async function restarts(): Promise<void> {
  const i = install("restart");
  const f = await feed();
  const port = 20_000 + (process.pid % 20_000);
  const said: string[] = [];
  const game = i.spawn(f, [`--remote-debugging-port=${port}`]);
  for (const out of [game.stdout, game.stderr]) out!.on("data", (d: Buffer) => said.push(d.toString()));
  const ready = await until(async () => READY.test(String(await inPage(port, note).catch(() => ""))), "the download", 50_000, 300).catch(() => false);
  check(ready, "2: downloaded");
  const before = processes(i.data);
  const checks = f.asked.filter((n) => n === "releases").length;
  // Not a real click: an off-screen window (--ozone headless) has no size. library-e2e sees the note.
  await inPage(port, "document.querySelector('.update-note').click()").catch(() => {});
  const again = await until(() => f.asked.filter((n) => n === "releases").length > checks, "the new version to start", 25_000).catch(() => false);
  check(again, "2: Restart: the game starts again by itself and looks for updates", again ? "" : said.join("").slice(-1500));
  const now = processes(i.data);
  check(hash(i.app) === newHash, "2: it is the new version");
  check(now.length > 0 && now.every((p) => !before.includes(p)), "2: nothing of the old one runs any more", { before, now });
  for (const p of now) {
    try {
      process.kill(p, "SIGTERM");
    } catch {
      // gone with its parent
    }
  }
  const gone = await until(() => processes(i.data).length === 0, "the new version to end", 15_000).catch(() => false);
  check(gone, "2: it ends when told to");
  f.close();
}

async function notWhileSinging(): Promise<void> {
  const i = install("singing");
  const f = await feed("slow");
  const a = await i.start(f);
  check(!!(await waitFor(a.page, isNote(DOWNLOADING), 30_000)), "3: downloading, with its progress");
  await a.page.evaluate("fetch('/api/v1/songs?limit=1&playable=true').then(r => r.json()).then(j => { ugApp.sing(j.items[0].id); })");
  await sleep(1500);
  const during = f.asked.length;
  await sleep(4000);
  check(f.asked.length === during, "3: nothing is asked for while the sing screen is open", f.asked.slice(during));
  await a.page.evaluate("ugApp.show(ugApp.select)");
  check(!!(await waitFor(a.page, isNote(DOWNLOADING), 20_000)) && f.asked.length > during, "3: afterwards it goes on");
  await closeApp(a.handle, 20_000);
  check(unchanged(i), "3: quitting in the middle of a download changes nothing", files(i));
  f.close();
}

async function leavesAlone(name: string, what: string, updates: string, kind: "good" | "damaged" | "without", wantFile: boolean): Promise<void> {
  const i = install(name, updates);
  const f = await feed(kind);
  const a = await i.start(f);
  if (wantFile) await until(() => f.asked.includes(newName), "the download", 30_000).catch(() => {});
  check(!!(await waitFor(a.page, isNote(AVAILABLE), 40_000)), `${what}: the note with the link`);
  await sleep(1000);
  check(!!(await waitFor(a.page, isNote(AVAILABLE), 30_000)) && f.asked.includes(newName) === wantFile, `${what}: file asked for: ${wantFile}`, f.asked);
  await closeApp(a.handle, 20_000);
  check(unchanged(i), `${what}: the game stays as it was`, files(i));
  f.close();
}

const parts = [
  installsOnQuit,
  restarts,
  notWhileSinging,
  () => leavesAlone("notify", "4 only tell me", "notify", "good", false).then(() => leavesAlone("damaged", "5 damaged file", "auto", "damaged", true)).then(() => leavesAlone("without", "5 release without update files", "auto", "without", false)),
];
const only = opt("only");
const wanted = (n: number) => !only || Number(only) === n + 1;
// The restart first and alone: when the new version starts is not in this test's hands.
const results = wanted(1) ? await Promise.allSettled([restarts()]) : [];
results.push(...(await Promise.allSettled(parts.filter((_, n) => n !== 1 && wanted(n)).map((part) => part()))));
for (const r of results) if (r.status === "rejected") check(false, "a part ran to its end", String(r.reason).slice(0, 1500));
rmSync(work, { recursive: true, force: true });
console.log(failureCount() ? `${failureCount()} failed` : "all passed");
process.exit(failureCount() ? 1 : 0);
