/**
 * ultragecko desktop shell: starts the `ultragecko` server, then shows the game UI it serves.
 *
 *   electron . [--library DIR]… [--data-dir DIR] [--server-bin=PATH | --server-url=URL] [--embedded-ui]
 *              [--dev] [--fullscreen] [--devtools] [--inactive] [--automation] [--window-size=WxH]
 *              [--ozone-platform=x11]
 *              [--sync-check [--songs=ID,…] [--count=N] [--seconds=N] [--at=S] [--report-dir=DIR]]
 *
 *  --library/--data-dir  passed through to the server (repeatable --library). --library overrides
 *                        the song folder chosen in the game for this run; --data-dir replaces the
 *                        per-user data directory (default: the server's, e.g. ~/.local/share/ultragecko).
 *  --server-bin          server binary (default: $ULTRAGECKO_BIN; in a packaged app the one bundled in
 *                        its resources, else the newest of target/{release,debug} in the repo).
 *  --server-url          use an already running server instead of starting one.
 *  --embedded-ui         serve the UI embedded in the binary instead of web/app/dist from the repo
 *                        (always so in a packaged app).
 *  --dev                 serve the UI from Vite (HMR), proxying /api and /ws to the server.
 *  --inactive            show the window without focusing it (automation).
 *  --automation          load the UI with ?automation=1: it exposes its test hooks (e2e, perf and
 *                        screenshot scripts; web/pitch/src/automation.ts).
 *  --sync-check          measure video sync on real songs, write a report, exit (see sync-check.ts).
 *
 * Environment (tests): ULTRAGECKO_TEST_FOLDER_PICK=FILE makes "choose folder" return the path
 * written in FILE (empty or missing file: cancelled) instead of opening the native dialog.
 * ULTRAGECKO_TEST_LATEST_VERSION=X.Y.Z makes the update check report X.Y.Z as the newest
 * release without asking GitHub; ULTRAGECKO_TEST_UPDATE_API=http://127.0.0.1:<port>/… makes it
 * ask that loopback URL instead (see update-check.ts), and ULTRAGECKO_TEST_UPDATE_FEED=<loopback
 * URL> is where a packaged game then downloads the new version from.
 *
 * Updates (update-check.ts, updates.ts, update-install.ts): only packaged apps ask GitHub, and
 * only with Settings → Updates on; a dev checkout, --automation and --sync-check never do unless
 * a test hook above is set.
 *
 * One instance per data directory: a second launch focuses the first window and exits (two
 * servers on one data directory would share its SQLite files and settings). With --data-dir the
 * Electron profile lives in <data-dir>/electron, so tests with their own data dirs run side by side.
 *
 * The default menu (and with it Ctrl+W, Ctrl+R, zoom and devtools shortcuts) exists only with
 * --dev; F11 toggles full screen always.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveServerBin, startServer, startVite } from "./server.js";
import { runSyncCheck } from "./sync-check.js";
import { checkForUpdate, RELEASES_PAGE, type UpdateInfo } from "./update-check.js";
import { createInstaller, relaunch, updateSupport } from "./update-install.js";
import { UPDATE_MODES, Updates, type UpdateMode } from "./updates.js";

/**
 * The repository checkout this shell runs from (dev), or null in a packaged app (AppImage,
 * deb, Windows installer): there the server binary and the licence files are in
 * process.resourcesPath and the UI is the one embedded in the server.
 */
const REPO_ROOT: string | null = app.isPackaged ? null : path.resolve(__dirname, "..", "..");
/** Port of the Vite dev server in --dev. */
const VITE_PORT = 5173;
const argv = process.argv.slice(1);

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}
/** All values of a repeatable option, as `--name=V` or `--name V`. */
function args(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1] !== undefined) out.push(argv[++i]);
    else if (argv[i].startsWith(`--${name}=`)) out.push(argv[i].slice(name.length + 3));
  }
  return out;
}
const flag = (name: string) => argv.includes(`--${name}`);

const syncCheckMode = flag("sync-check");
/** Start-up milestones (ms of performance.now(), i.e. since this process started), read by e2e/perf.mts. */
const startup: Record<string, number> = {};
(globalThis as { __ugStartup?: Record<string, number> }).__ugStartup = startup;
const mark = (name: string) => (startup[name] ??= performance.now());
/** Shutdown steps (server, Vite), newest first; each may be async. */
const cleanups: (() => void | Promise<void>)[] = [];
/** For process "exit", which cannot wait: steps that act at once. */
const cleanupsNow: (() => void)[] = [];
let cleaning: Promise<void> | null = null;
const cleanup = (): Promise<void> =>
  (cleaning ??= (async () => {
    while (cleanups.length) {
      try {
        await cleanups.pop()!();
      } catch (e) {
        console.error("[shell] cleanup:", e);
      }
    }
  })());
const cleanupNow = () => {
  while (cleanupsNow.length) cleanupsNow.pop()!();
};

// Our output goes to whoever started us. When that reader is gone (a closed terminal, a test
// driver that ended), a write fails with EPIPE; unhandled, that error would end up in
// Electron's "A JavaScript error occurred" dialog, which blocks the main process (no quit, no
// server shutdown). Logging is not worth that.
for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});

const devMode = flag("dev");
const dataDirArg = args("data-dir")[0];
if (dataDirArg) app.setPath("userData", path.join(path.resolve(dataDirArg), "electron"));
// On Windows Electron's default profile folder (%APPDATA%\ultragecko) is the server's data
// directory too: keep the browser profile in a subfolder there, as with --data-dir.
else if (process.platform === "win32" && app.isPackaged) app.setPath("userData", path.join(app.getPath("appData"), "ultragecko", "electron"));
// --server-url runs against someone else's server: no data directory of ours to protect.
const singleInstance = arg("server-url") !== undefined || syncCheckMode || app.requestSingleInstanceLock();
if (!singleInstance) {
  console.log("[shell] ultragecko is already running; focusing it");
  app.quit();
}
let mainWindow: BrowserWindow | null = null;
app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

/** True if the loopback server URL is plain HTTP on this machine. */
function isLoopbackHttp(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

// Wayland vs X11: Electron >= 38 defaults to --ozone-platform-hint=auto. To force XWayland
// pass --ozone-platform=x11 on the *command line* (app.commandLine is too late; see
// docs/spike-shell-playback.md).

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function createWindow(): BrowserWindow {
  const [w, h] = (arg("window-size") ?? "1280x720").split("x").map(Number);
  const inactive = flag("inactive") || syncCheckMode;
  const win = new BrowserWindow({
    width: w || 1280,
    height: h || 720,
    backgroundColor: "#0b0616",
    title: "ultragecko",
    // The sleeping tokay gecko (shell/assets).
    icon: path.join(__dirname, "..", "assets", process.platform === "win32" ? "icon.ico" : "icon.png"),
    autoHideMenuBar: true,
    fullscreen: flag("fullscreen"),
    show: !inactive,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A karaoke game starts music without a click on the page.
      autoplayPolicy: "no-user-gesture-required",
      // Hidden/occluded windows get throttled timers otherwise; the game must keep time.
      backgroundThrottling: false,
      additionalArguments: syncCheckMode ? ["--ug-sync-check"] : [],
    },
  });
  // Never create a hidden window for playback: hidden windows get ~1 Hz rAF (spike doc).
  if (inactive) win.once("ready-to-show", () => win.showInactive());
  win.once("ready-to-show", () => mark("readyToShow"));
  win.webContents.once("did-finish-load", () => mark("didFinishLoad"));

  win.webContents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && input.key === "F11") {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow = win;
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

async function main(): Promise<void> {
  mark("appReady");
  // No default menu: its accelerators close (Ctrl+W), reload (Ctrl+R) or zoom the game by
  // accident. --dev keeps it for reload and devtools.
  if (!devMode) Menu.setApplicationMenu(null);
  // Microphones, and only for the game UI itself: no camera, notifications, etc., and
  // nothing for any other origin. The origin is known once the server is up (below).
  let uiOrigin = "";
  const audioOnly = (details: { mediaTypes?: string[] }) =>
    (details.mediaTypes ?? []).length > 0 && (details.mediaTypes ?? []).every((t) => t === "audio");
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = originOf(details.requestingUrl ?? wc.getURL());
    callback(permission === "media" && origin === uiOrigin && audioOnly(details as { mediaTypes?: string[] }));
  });
  // enumerateDevices() shows device names only when this check passes.
  session.defaultSession.setPermissionCheckHandler(
    (_wc, permission, requestingOrigin) => permission === "media" && originOf(requestingOrigin) === uiOrigin,
  );
  // IPC only from the game UI's own page (its main frame, on the UI origin).
  const fromUi = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const frame = event.senderFrame;
    const ok =
      !!frame && frame.parent === null && uiOrigin !== "" && originOf(frame.url) === uiOrigin;
    if (!ok) console.warn(`[shell] ignored IPC from ${frame?.url ?? "an unknown frame"}`);
    return ok;
  };
  ipcMain.on("app:quit", (event) => {
    if (fromUi(event)) app.quit();
  });
  // The song folder picker (Settings → Library and the first-start screen).
  ipcMain.handle("library:choose-folder", async (event): Promise<string | null> => {
    if (!fromUi(event)) return null;
    const stub = process.env.ULTRAGECKO_TEST_FOLDER_PICK;
    if (stub) {
      const picked = existsSync(stub) ? readFileSync(stub, "utf8").trim() : "";
      return picked || null;
    }
    const owner = BrowserWindow.fromWebContents(event.sender);
    const opts: Electron.OpenDialogOptions = {
      title: "Choose your song folder",
      buttonLabel: "Use this folder",
      properties: ["openDirectory"],
    };
    const res = owner ? await dialog.showOpenDialog(owner, opts) : await dialog.showOpenDialog(opts);
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });
  // Library overview: a song's file in the file manager (only shown there, never opened).
  ipcMain.on("library:show-file", (event, file: unknown) => {
    if (fromUi(event) && typeof file === "string" && path.isAbsolute(file) && existsSync(file)) shell.showItemInFolder(file);
  });
  // Updates (updates.ts): the game passes its setting on, and when somebody sings.
  ipcMain.on("update:mode", (event, mode: unknown) => {
    if (fromUi(event) && UPDATE_MODES.includes(mode as UpdateMode)) void updates.setMode(mode as UpdateMode);
  });
  ipcMain.handle("update:support", () => updateSupport());
  ipcMain.on("update:singing", (event, singing: unknown) => {
    if (fromUi(event)) updates.setSinging(singing === true);
  });
  ipcMain.on("update:restart", (event) => {
    if (!fromUi(event) || !updates.installsOnQuit) return;
    restartAfterUpdate = true;
    app.quit();
  });
  // "Update available": the releases page in the system browser (a fixed URL).
  ipcMain.on("update:open", (event) => {
    if (fromUi(event)) void shell.openExternal(RELEASES_PAGE).catch((e: unknown) => console.error("[shell] opening the releases page:", e));
  });

  let serverUrl = arg("server-url");
  if (serverUrl !== undefined && !isLoopbackHttp(serverUrl)) {
    // The UI's origin gets microphone access and the IPC bridge: only a server on this machine.
    throw new Error(`--server-url must be http://127.0.0.1:<port>/ or http://localhost:<port>/ (got ${serverUrl})`);
  }
  if (!serverUrl) {
    const serverArgs = [
      ...args("library").flatMap((d) => ["--library", path.resolve(d)]),
      ...args("data-dir").flatMap((d) => ["--data-dir", path.resolve(d)]),
    ];
    // The dev server's origin talks to the server through its proxy (the server refuses
    // other origins).
    if (devMode) serverArgs.push("--allow-origin", `http://localhost:${VITE_PORT}`);
    // Running from the repo: serve the current UI builds from disk, so a release binary
    // with older embedded copies never shows a stale UI (--embedded-ui to use the embedded).
    if (REPO_ROOT && !flag("embedded-ui")) {
      const ui = path.join(REPO_ROOT, "web", "app", "dist");
      const mic = path.join(REPO_ROOT, "web", "mic", "dist");
      if (existsSync(path.join(ui, "index.html"))) serverArgs.push("--ui-dir", ui);
      if (existsSync(path.join(mic, "mic.html"))) serverArgs.push("--web-dir", mic);
    }
    mark("serverSpawn");
    const server = await startServer({
      bin: resolveServerBin(REPO_ROOT, arg("server-bin")),
      // The server writes only to its data directory; a packaged app's own folder may be
      // read-only (the AppImage mount) and is no place for anything.
      cwd: REPO_ROOT ?? app.getPath("home"),
      args: serverArgs,
    });
    cleanups.push(server.stop);
    cleanupsNow.push(server.stopNow);
    server.onUnexpectedExit((reason, lastOutput) => void serverDied(reason, lastOutput));
    mark("serverReady");
    serverUrl = server.info.http_url;
    console.log(`[shell] server ready: ${serverUrl} (phones: ${server.info.phone_url})`);
  }

  let uiUrl = serverUrl;
  if (devMode) {
    if (!REPO_ROOT) throw new Error("--dev needs a repository checkout");
    const vite = await startVite(REPO_ROOT, serverUrl, VITE_PORT);
    cleanups.push(vite.stop);
    cleanupsNow.push(vite.stop);
    uiUrl = vite.url;
  }
  const origin = new URL(uiUrl).origin;
  uiOrigin = origin;

  const win = createWindow();
  mark("windowCreated");
  // Single-page UI: no navigation away from it, also not by redirects or in subframes.
  const stayHome = (event: { preventDefault(): void }, url: string) => {
    if (originOf(url) !== origin) event.preventDefault();
  };
  win.webContents.on("will-navigate", stayHome);
  win.webContents.on("will-redirect", stayHome);
  win.webContents.on("will-frame-navigate", (event) => stayHome(event, event.url));

  if (syncCheckMode) {
    const code = await runSyncCheck({
      win,
      url: uiUrl,
      reportDir: path.resolve(
        arg("report-dir") ?? (REPO_ROOT ? path.join(REPO_ROOT, "testdata", "generated", "sync-check") : path.join(app.getPath("userData"), "sync-check")),
      ),
      query: {
        synccheck: "1",
        ...(arg("songs") ? { songs: arg("songs")! } : {}),
        ...(arg("count") ? { count: arg("count")! } : {}),
        ...(arg("seconds") ? { seconds: arg("seconds")! } : {}),
        ...(arg("at") ? { at: arg("at")! } : {}),
        ...(arg("warmup") ? { warmup: arg("warmup")! } : {}),
      },
    });
    await cleanup();
    app.exit(code);
    return;
  }

  if (flag("automation")) {
    const u = new URL(uiUrl);
    u.searchParams.set("automation", "1");
    uiUrl = u.toString();
  }
  await win.loadURL(uiUrl);
  if (flag("devtools")) win.webContents.openDevTools({ mode: "detach", activate: false });
}

/** Asked once per run (updates.ts), so GitHub is asked once at every start. */
function checkUpdate(): Promise<UpdateInfo | null> {
  return (async () => {
    const fake = process.env.ULTRAGECKO_TEST_LATEST_VERSION;
    const testApi = process.env.ULTRAGECKO_TEST_UPDATE_API;
    const current = app.getVersion();
    if (fake) return checkForUpdate({ current, fetch: fakeReleases(fake) });
    if (testApi && isLoopbackHttp(testApi)) {
      return checkForUpdate({ current, cacheFile: path.join(app.getPath("userData"), "update-check.json"), apiUrl: testApi, timeoutMs: 3000 });
    }
    // Developers update with git, and tests must not depend on (or wait for) the network.
    if (!app.isPackaged || flag("automation") || syncCheckMode) return null;
    return checkForUpdate({ current, cacheFile: path.join(app.getPath("userData"), "update-check.json") });
  })().catch(() => null);
}

const testFeed = process.env.ULTRAGECKO_TEST_UPDATE_FEED;
const updates = new Updates({
  check: checkUpdate,
  installer: createInstaller(argv, testFeed && isLoopbackHttp(testFeed) ? testFeed : undefined),
  onChange: (state) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("update:state", state);
  },
  log: (message) => console.error(`[update] ${message}`),
});
/** "Restart" on the update note: the new version starts when this one is gone. */
let restartAfterUpdate = false;

/** A fetch that answers with a releases list holding only `version` (ULTRAGECKO_TEST_LATEST_VERSION). */
function fakeReleases(version: string): typeof fetch {
  return (async () => Response.json([{ tag_name: `v${version}`, draft: false, prerelease: true }])) as typeof fetch;
}

/**
 * The server went away while the game runs (crash, killed): tell the player why and offer a
 * restart, instead of leaving a UI whose every request fails.
 */
async function serverDied(reason: string, lastOutput: string[]): Promise<void> {
  console.error(`[shell] the game server stopped unexpectedly: ${reason}`);
  const detail =
    `The game server stopped: ${reason}.\n\n` +
    (lastOutput.length ? `Its last messages:\n${lastOutput.slice(-8).join("\n")}\n\n` : "") +
    "Restart ultragecko to continue. Your settings, highscores and queue are kept.";
  const opts: Electron.MessageBoxOptions = {
    type: "error",
    title: "ultragecko",
    message: "The game stopped working",
    detail,
    buttons: ["Restart", "Quit"],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const { response } = mainWindow ? await dialog.showMessageBox(mainWindow, opts) : await dialog.showMessageBox(opts);
  await cleanup();
  if (response === 0) relaunch(argv);
  app.exit(response === 0 ? 0 : 1);
}

if (singleInstance) {
  app
    .whenReady()
    .then(main)
    .catch(async (e: unknown) => {
      console.error("[shell] fatal:", e);
      await cleanup();
      // A user who double-clicked the app sees no console: say what went wrong.
      if (!syncCheckMode && !flag("inactive")) {
        dialog.showErrorBox("ultragecko could not start", e instanceof Error ? e.message : String(e));
      }
      app.exit(1);
    });
}

app.on("window-all-closed", () => {
  if (!syncCheckMode) app.quit();
});
// Let the server shut down cleanly before Electron exits (bounded: server.stop() escalates to
// SIGKILL after 5 s, and the exit happens after 8 s whatever is still pending). A downloaded
// update goes in place after that, when nothing of the old version runs any more; not when the
// game is ended by a signal (the computer shutting down).
let quitting = false;
app.on("will-quit", (event) => {
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  // From here on nothing may stop the exit: an uncaught error is logged instead of showing
  // Electron's blocking error dialog.
  process.on("uncaughtException", (e) => console.error("[shell] error while quitting:", e));
  console.log("[shell] quitting");
  const limit = setTimeout(() => app.exit(0), 8000);
  void cleanup()
    .then(() => {
      // Copying the new version may take a moment on a slow disk.
      if (updates.installsOnQuit) clearTimeout(limit);
      return updates.installOnQuit(restartAfterUpdate);
    })
    .finally(() => app.exit(0));
});
process.on("exit", cleanupNow);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void cleanup().finally(() => app.exit(0));
  });
}
