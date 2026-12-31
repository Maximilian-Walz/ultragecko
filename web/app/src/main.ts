/**
 * App entry: loads settings, then shows one screen at a time
 * (song select -> sing -> results -> song select; settings from song select). Without a
 * usable song folder it starts on "Choose your song folder" (screens/library-picker.ts).
 * `?synccheck=…` runs the automated video sync check instead (see synccheck/).
 */
import { exposeForAutomation } from "@ultragecko/pitch/automation.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import { AudioEngine } from "./playback/audio-engine";
import { livePitchNodes } from "@ultragecko/pitch/detector.ts";
import { api } from "./api";
import { shell } from "./bridge";
import { installKeyboard, setInputTarget } from "./input";
import { mics } from "./mics/manager";
import { installQueue, queueHandoff, queueSingerPrompt, queueSongEnded, queueSongStarted } from "./queue";
import { GeckoScreen } from "./screens/gecko";
import { LibraryPickerScreen } from "./screens/library-picker";
import { MicSetupScreen } from "./screens/mic-setup";
import { ResultsScreen } from "./screens/results";
import { ResultsPreviewScreen } from "./screens/results-preview";
import { screenInput, unmountScreen, type Screen } from "./screens/screen";
import { SettingsScreen, type LinkName } from "./screens/settings";
import { SingScreen, type SingOptions } from "./screens/sing";
import { SongSelectScreen } from "./screens/song-select";
import { SoundPreviewScreen } from "./screens/sound-preview";
import { settings } from "./settings";
import { loadFonts } from "./theme/fonts";
import { installLook } from "./theme/look";
import { sfx } from "./theme/sfx";
import { installUiSounds } from "./theme/ui-sounds";
import { audioContext } from "./playback/clock";
import { h } from "./ui/dom";
import { showNotice } from "./ui/notice";

class App {
  current: Screen | null = null;
  private readonly root = document.getElementById("app")!;
  readonly select: SongSelectScreen;

  constructor() {
    this.select = new SongSelectScreen({
      onSing: (song) => this.sing(song.id),
      onSettings: () => this.settings(),
      onMics: () => this.micSetup(() => this.show(this.select)),
      onQuit: () => (shell ? shell.quit() : window.close()),
    });
  }

  show(screen: Screen): void {
    const prev = this.current;
    if (prev) {
      unmountScreen(prev);
      prev.el.remove();
    }
    this.current = screen;
    screen.el.classList.add("entering");
    this.root.append(screen.el);
    screen.mount();
    setInputTarget(screenInput(screen));
    // Opacity-only transition: composited, and finished before singing starts.
    requestAnimationFrame(() => requestAnimationFrame(() => screen.el.classList.remove("entering")));
  }

  /** `from`: coming back from that sub-screen (its row stays focused). */
  settings(from?: LinkName): void {
    this.show(
      new SettingsScreen(
        () => this.show(this.select),
        {
          mics: () => this.micSetup(() => this.settings("mics")),
          previewResults: () => this.previewResults(),
          previewSounds: () => this.show(new SoundPreviewScreen(() => this.settings("previewSounds"))),
          previewGeckos: () => this.show(new GeckoScreen(() => this.settings("previewGeckos"))),
        },
        from,
        () => this.select.resetLibrary(),
      ),
    );
  }

  /** Settings → Preview results (made-up results; nothing is saved). */
  previewResults(): ResultsPreviewScreen {
    const screen = new ResultsPreviewScreen(() => this.settings("previewResults"), this.select.focused()?.id ?? null);
    this.show(screen);
    return screen;
  }

  /** `at`: the mic whose player's look was just changed. */
  micSetup(onBack: () => void, at?: string): MicSetupScreen {
    const screen = new MicSetupScreen(onBack, (key) => this.gecko(key, () => this.micSetup(onBack, key)), at);
    this.show(screen);
    return screen;
  }

  /** The look of a player of this computer's mics. */
  private gecko(key: string, onBack: () => void): void {
    const player = mics().players().find((p) => p.key === key);
    if (!player) return;
    const save = (gecko: GeckoAvatar | null) => settings.updateMic(key, settings.mic(key).label, { gecko });
    this.show(new GeckoScreen(onBack, { name: player.name, gecko: settings.mic(key).gecko, save }));
  }

  /**
   * `queueEntry`: the song comes from the party queue (see queue/); `auto`: by itself, after
   * the results screen's countdown. It leaves the queue once its singers are known.
   */
  sing(songId: string, opts: SingOptions = {}, queueEntry?: number, auto = false): SingScreen {
    const askSingers = opts.singers ? undefined : queueSingerPrompt(songId, queueEntry, auto);
    let started = false;
    const start = () => {
      if (!started) queueSongStarted(songId, queueEntry);
      started = true;
    };
    if (!askSingers) start();
    // Back on song select, this song is selected.
    this.select.sung(songId);
    const screen: SingScreen = new SingScreen(
      songId,
      {
        onSingers: start,
        onFinished: (result) => {
          queueSongEnded();
          const results = new ResultsScreen(result, () => this.show(this.select));
          queueHandoff(results);
          this.show(results);
        },
        onQuit: () => {
          if (started) queueSongEnded();
          this.show(this.select);
        },
      },
      { askSingers, ...opts },
    );
    this.show(screen);
    return screen;
  }
}

/** A phone or mic appearing in the list: the neon sign buzzing on (menus only). */
function connectSounds(): void {
  const m = mics();
  const startedAt = performance.now();
  let known = new Set(m.list().filter((x) => x.connected).map((x) => x.key));
  // Local inputs close and reopen around singing: only one never seen before buzzes
  // (phones joining always do), so coming back to song select stays quiet.
  const seenLocal = new Set(m.list().filter((x) => x.kind !== "phone").map((x) => x.key));
  m.onChange(() => {
    const list = m.list();
    const now = new Set(list.filter((x) => x.connected).map((x) => x.key));
    const fresh = list.some((x) => x.connected && !known.has(x.key) && (x.kind === "phone" || !seenLocal.has(x.key)));
    for (const x of list) if (x.kind !== "phone") seenLocal.add(x.key);
    known = now;
    if (fresh && performance.now() - startedAt > 3000) sfx.play("connect");
  });
}

/**
 * "Update available" on song select: asked of the shell (shell/src/update-check.ts) at start
 * and whenever Settings → Check for updates is switched on; hidden while it is off. No
 * answer (offline, error, a browser without the shell) shows nothing.
 */
function installUpdateNote(select: SongSelectScreen): void {
  let asked = false;
  const apply = () => {
    if (!settings.value.checkForUpdates) {
      select.setUpdate(null);
      return;
    }
    if (asked || !shell?.checkForUpdate) return;
    asked = true;
    void shell
      .checkForUpdate()
      .then((u) => select.setUpdate(u && settings.value.checkForUpdates ? u : null))
      .catch(() => {
        asked = false;
      });
  };
  apply();
  let on = settings.value.checkForUpdates;
  settings.subscribe((s) => {
    if (s.checkForUpdates === on) return;
    on = s.checkForUpdates;
    asked = false;
    apply();
  });
}

/**
 * Start splash: the large wordmark strikes on over the song select, holds, and switches
 * off in place while the toolbar's wordmark strikes on (no movement; styles/wordmark.css
 * .intro).
 * Purely decorative: input works from the first frame, nothing waits for it.
 */
function introWordmark(): void {
  const fx = settings.value.effects;
  if (fx === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    document.documentElement.classList.add("intro-done");
    return;
  }
  const el = h(
    "div",
    { class: "intro", "aria-hidden": "true" },
    h("div", "intro-sign wordmark", h("span", "wm-ultra", "ultra"), h("span", "wm-gecko", "gecko")),
  );
  document.body.append(el);
  // Timings as in styles/wordmark.css (.intro: --strike, --hold-until + the fade).
  const strikeMs = fx === "full" ? 250 : 100;
  const endMs = fx === "full" ? 2000 + 700 : 1100 + 450;
  // The sign buzzing on, in step with the flicker (the "connect" sound; interface sounds apply).
  const ctx = audioContext();
  const buzz = window.setTimeout(() => {
    if (!el.isConnected) return;
    if (ctx.state === "running") sfx.play("connect");
    else void ctx.resume().then(() => sfx.play("connect"), () => {});
  }, strikeMs);
  const done = () => {
    clearTimeout(buzz);
    el.remove();
    // The toolbar wordmark strikes on once, at start (not again on every return).
    window.setTimeout(() => document.documentElement.classList.add("intro-done"), 1600);
    window.removeEventListener("keydown", skip, true);
    window.removeEventListener("pointerdown", skip, true);
  };
  // Any key or click ends the splash at once (the key still does its job).
  const skip = () => {
    if (!el.isConnected) return;
    document.documentElement.classList.add("intro-done");
    done();
  };
  window.addEventListener("keydown", skip, true);
  window.addEventListener("pointerdown", skip, true);
  window.setTimeout(done, endMs + 100);
}

async function main(): Promise<void> {
  // Start-up milestones for shell/e2e/perf.mts (User Timing marks, no effect otherwise).
  performance.mark("ug:main");
  installKeyboard();
  // Settings that could not be loaded or saved: a banner with a retry, on every screen.
  settings.onProblem((p) => showNotice(p && { message: p.message, action: { label: "Retry", run: () => p.retry() } }));
  await settings.load();
  performance.mark("ug:settings");
  installLook();
  void loadFonts();
  // No player set up yet (looked at before the first input becomes one by itself): the game
  // opens the microphones first.
  const noPlayers = !settings.loadError && !Object.values(settings.value.mics).some((m) => m.player);
  // Phones and the players' local mics connect in the background.
  void mics()
    .start()
    .catch((e: unknown) => console.error("microphones", e));
  const app = new App();
  // Interface sounds for keys and clicks, the same on every screen and overlay.
  installUiSounds(() => app.current);
  const params = new URLSearchParams(location.search);
  if (params.has("synccheck")) {
    const { runSyncCheck } = await import("./synccheck/sync-check");
    await runSyncCheck(app, params);
    return;
  }
  const showFirst = () => {
    if (noPlayers) app.micSetup(() => app.show(app.select));
    else app.show(app.select);
  };
  // No song folder yet, or the saved one is not there: ask for one first.
  const lib = await api.library().catch(() => null);
  if (lib && lib.status !== "ready") {
    app.show(
      new LibraryPickerScreen(lib, {
        onReady: () => {
          app.select.resetLibrary();
          showFirst();
        },
        onQuit: () => (shell ? shell.quit() : window.close()),
      }),
    );
  } else showFirst();
  introWordmark();
  connectSounds();
  installUpdateNote(app.select);
  installQueue({
    get current() {
      return app.current;
    },
    select: app.select,
    singQueued: (e, auto) => app.sing(e.song.id, {}, e.id, auto),
  });
  // Handles for automation only (e2e tests drive the UI through the keyboard; see automation.ts).
  exposeForAutomation("ugApp", app);
  exposeForAutomation("ugMics", mics);
  exposeForAutomation("ugSettings", settings);
  exposeForAutomation("ugPitch", { liveNodes: livePitchNodes });
  exposeForAutomation("ugAudio", { AudioEngine });
  exposeForAutomation("ugSfx", sfx);
}

export type { App };
void main();
