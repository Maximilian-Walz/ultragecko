/**
 * Sing screen: plays one song with its background video, note highway and lyrics, and
 * scores every player who has a microphone.
 *
 * Clocks: `engine` (AudioEngine) is the master clock in audio time. Everything drawn uses
 * `display`, the same clock plus the user's A/V offset, evaluated for the moment the frame
 * reaches the screen (rAF time + compositor lead). Scoring uses `engine` only: mic frames
 * are mapped to song time through the engine's playback history (sing/scoring.ts,
 * docs/mic-timing.md).
 */
import type { GameSong, LineResult, ScoreSummary } from "@ultragecko/game-wasm";
import { loadGeckos } from "@ultragecko/pitch/gecko/picture.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import { artistOf, shownTitle, songLine, tagTexts, type PartOf } from "@ultragecko/pitch/queue.ts";
import { api, type SongDetail } from "../api";
import type { InputEvent } from "../input";
import { mics } from "../mics/manager";
import { AudioEngine, type LoadResult } from "../playback/audio-engine";
import { audioContext, OffsetClock } from "../playback/clock";
import { songGain } from "../playback/loudness";
import { settings, type Difficulty } from "../settings";
import { Background } from "../sing/background";
import { buildTimeline, type SongTimeline } from "../sing/chart";
import { loadGameSong } from "../sing/game";
import { HOLD_LOCAL_MS, HOLD_PHONE_MS, LivePitch } from "../sing/pitch-dot";
import { createPlayers, type PlayerState, type Singer } from "../sing/players";
import { defaultSingers } from "../sing/singers";
import { SingRenderer } from "../sing/renderer";
import { micIndicator, MicPitchSource, PlayerScoring } from "../sing/scoring";
import { skipOffer, type SkipOffer } from "../sing/skip";
import { RingBuffer, summarize } from "../stats";
import { loadFonts } from "../theme/fonts";
import { sfx, type SoundName } from "../theme/sfx";
import { formatTime, h } from "../ui/dom";
import { goButton, key } from "../ui/keys";
import type { Screen } from "./screen";

/** No animation frame for this long: the stall watchdog takes over scoring... */
const STALL_MS = 250;
/** ...checking this often (timers are not throttled: backgroundThrottling is off). */
const WATCHDOG_MS = 100;
/** Free seeking step (←/→); marks the run as practice. */
const SEEK_STEP_MS = 10_000;
/**
 * Title card: shown big for about this long in all (the loading time counts), then it
 * switches off in place and a small, quiet title · artist label fades in at the top left
 * and stays for the rest of the song (someone joining later sees what is being sung).
 */
const TITLE_READ_MS = 2_800;
/** Shortest big appearance after the start; with less time it goes straight to the corner. */
const TITLE_MIN_MS = 900;
/** The big card is gone this long before the first note (the lane shows the first line). */
const TITLE_LEAD_IN_MS = 4_000;
/**
 * Menu sounds while paused only when no note sounds at the position or starts within this
 * long after it: the tail of a sound must never reach a scored note through the mics.
 */
const MENU_SOUND_CLEAR_MS = 1_500;
/** How long the button for the pause menu stays after the mouse moved. */
const MENU_BUTTON_MS = 2_500;
/** F3: the timing / sync diagnostics overlay (a diagnostic, not a setting: for this session only). */
let syncHudShown = false;

/** One player's outcome, for the results screen and highscores. */
export interface PlayerResult {
  name: string;
  color: string;
  difficulty: Difficulty;
  /** The limit in cents that counted instead; null: the level. */
  cents: number | null;
  /** 1-based voice number for duets, else null. */
  voice: number | null;
  voiceName: string | null;
  /** null: the player had no microphone. */
  summary: ScoreSummary | null;
  /** Completed lines in completion order. */
  lines: LineResult[];
  /** Number of lines of the player's voice (VoiceChart lines, including empty ones). */
  lineCount: number;
  /** 0-based player slot (order and shape). */
  slot: number;
  gecko: GeckoAvatar;
  /** Share of the mic's frames inside notes that were voiced; null: no frames (see theme/ranks.ts). */
  voicedShare: number | null;
}

export interface SingResult {
  song: SongDetail;
  players: PlayerResult[];
  /** True if the song played to its end or was finished from the pause menu (false: quit). */
  completed: boolean;
  /** Free seeking was used: highscores are not saved. */
  practice: boolean;
  /** Ended early from the pause menu. */
  finishedEarly: boolean;
}

/** Asks who sings, on top of the loading song (queue/join-panel.ts). */
export interface SingerPrompt {
  readonly el: HTMLElement;
  /** Settles when the song may start; never when it is given up. */
  readonly singers: Promise<Singer[]>;
  /** The sound for the input just handled (undefined: the usual one). */
  readonly sound: SoundName | null | undefined;
  /** False: not used (Esc then goes back). */
  handleInput(e: InputEvent): boolean;
  dispose(): void;
}

/** The duet parts as others can change them while the game asks (queue/index.ts `queueParts`). */
export interface RemoteParts {
  change(p: PartOf): void;
  close(): void;
}

/** An open "Something's wrong" panel (queue/flag-panel.ts). */
export interface FlagPrompt {
  readonly el: HTMLElement;
  sound: SoundName | null | undefined;
  handleInput(e: InputEvent): boolean;
}

export interface SingCallbacks {
  /** The game asks who sings which voice; `onChange`: changed on a phone. */
  remoteParts?(voices: string[], singers: PartOf[], onChange: (p: PartOf) => void): RemoteParts;
  /** "Something's wrong" in the pause menu: flags the song at `atMs` and asks what it is. */
  flag?(song: SongDetail, atMs: number, onClose: () => void): FlagPrompt;
  /** The singers are known (after `askSingers`), or the song can not be played after all. */
  onSingers?(): void;
  onFinished(result: SingResult): void;
  onQuit(): void;
}

/** Options for automation (tests) and tools; the game itself passes only `askSingers`. */
export interface SingOptions {
  /** Start position (ms) instead of #START. */
  fromMs?: number;
  /** End position (ms) instead of #END / the audio end. */
  toMs?: number;
  /** Called before playback starts; returns the context time to start at (aligned start). */
  startAt?: (screen: SingScreen) => Promise<number | undefined>;
  /** Who sings (default: `askSingers`, else `defaultSingers`). */
  singers?: Singer[];
  askSingers?: () => SingerPrompt;
  /** Voice per player (duets); skips the parts panel. */
  tracks?: number[];
  /** false: decode the whole audio file before starting (the perf harness compares). */
  quickStart?: boolean;
}

type State = "joining" | "loading" | "parts" | "error" | "playing" | "paused" | "finished";

/** Rolling timing statistics, shown in the HUD and read by the sync check. */
export class PlaybackStats {
  readonly frameTimes = new RingBuffer(600);
  readonly presentedDrift = new RingBuffer(600);
  readonly controllerDrift = new RingBuffer(600);
  readonly drawMs = new RingBuffer(600);

  clear(): void {
    this.frameTimes.clear();
    this.presentedDrift.clear();
    this.controllerDrift.clear();
    this.drawMs.clear();
  }
}

export class SingScreen implements Screen {
  readonly el: HTMLElement;
  readonly engine = new AudioEngine(audioContext());
  readonly display = new OffsetClock(this.engine, () => settings.value.avOffsetMs);
  readonly stats = new PlaybackStats();
  readonly mics = mics();
  song: SongDetail | null = null;
  gameSong: GameSong | null = null;
  timeline: SongTimeline | null = null;
  background: Background | null = null;
  renderer: SingRenderer | null = null;
  players: PlayerState[] = [];
  /** Scorer per player (null: no mic), same order as `players`. */
  scoring: (PlayerScoring | null)[] = [];
  state: State = "loading";
  practice = false;
  /** Compositor lead: expectedDisplayTime − rAF time (from video frame callbacks). */
  displayLeadMs = 1000 / 60;
  /** Called every animation frame while mounted (sync check hook). */
  onFrame: ((now: number, dt: number) => void) | null = null;

  private canvas = h("canvas", "sing-canvas");
  private bgHost = h("div", "sing-bg-host");
  private overlay = h("div", "sing-overlay");
  private hud = h("pre", "sync-hud");
  private hint = h("div", "sing-hint");
  private menuButton = h("p", "sing-menu-button", ...key("Esc", "Menu", "back"));
  private menuButtonTimer = 0;
  private practiceTag = h("div", "practice-tag", "Practice · highscores off");
  private titleCard: HTMLElement | null = null;
  /** When the current title card first appeared (performance.now()). */
  private titleShownAt = 0;
  private cornerLabel: HTMLElement | null = null;
  /** Top-left row: the song label, then the practice tag. */
  private topLeft = h("div", "sing-top-left");
  private pauseMenu: HTMLElement | null = null;
  /** Small "paused" chip of a quick pause (Space), when no menu is open. */
  private pauseChip: HTMLElement | null = null;
  private pauseIndex = 0;
  /** Over the pause menu. */
  private flagPrompt: FlagPrompt | null = null;
  private prompt: SingerPrompt | null = null;
  private partsPanel: HTMLElement | null = null;
  private partsIndex = 0;
  private partsResolve: (() => void) | null = null;
  private remoteParts: RemoteParts | null = null;
  private raf = 0;
  private lastFrame = 0;
  /** performance.now() of the last animation frame (the stall watchdog compares against it). */
  private lastFrameAt = 0;
  private watchdogTimer = 0;
  /** Scoring steps run by the stall watchdog (tests read it). */
  stalledSteps = 0;
  private hudTimer = 0;
  private abort = new AbortController();
  /** Loading steps, ms from the start of loading (read by shell/e2e/perf.mts). */
  readonly loadTimes: Partial<
    Record<"detailMs" | "chartMs" | "audioFetchMs" | "audioDecodeMs" | "readyMs" | "playingMs" | "audioCompleteMs" | "audioFullDecodeMs", number>
  > = {};
  /** How the audio was loaded for the start (head or whole file; perf harness, tests). */
  audioStart: LoadResult | null = null;
  private startMs = 0;
  /** Where the song ends: #END, else the audio's end (Infinity until the whole audio is decoded). */
  private endMs = Infinity;
  /** #END if the chart has one (after the start), else Infinity. */
  private chartEndMs = Infinity;
  private titleUntil = 0;
  private resizeObs = new ResizeObserver(() => this.renderer?.resize());
  private sources: MicPitchSource[] = [];
  /** Mic subscriptions of the players' live pitch (the playhead's pitch dot). */
  private liveSubs: (() => void)[] = [];
  /** Sorted, merged [start, end] intervals of all notes in use (skip targets). */
  private sungSpans: [number, number][] = [];
  /** Interface sounds may still start until then although the song plays (resuming at a quiet spot). */
  private soundGraceUntil = 0;
  /** Interface sounds held back: a restart is about to play from a note. */
  private holdSounds = false;
  /** The sound for the input just handled (see `inputSound`); undefined: the usual one. */
  private sound: SoundName | null | undefined = undefined;

  constructor(
    readonly songId: string,
    private readonly cb: SingCallbacks,
    readonly opts: SingOptions = {},
  ) {
    this.practiceTag.hidden = true;
    this.topLeft.append(this.practiceTag);
    this.overlay.append(this.topLeft);
    this.el = h(
      "div",
      "screen sing",
      this.bgHost,
      h("div", "sing-scrim"),
      this.canvas,
      this.overlay,
      this.hint,
      this.menuButton,
      this.hud,
    );
    // The mouse has no Esc: moving it shows a button for the menu.
    this.el.addEventListener("mousemove", () => {
      if (this.state !== "playing") return;
      this.menuButton.classList.add("visible");
      clearTimeout(this.menuButtonTimer);
      this.menuButtonTimer = window.setTimeout(() => this.menuButton.classList.remove("visible"), MENU_BUTTON_MS);
    });
  }

  mount(): void {
    // Interface sounds would reach the live microphones as pitch: none while the song
    // plays. Menus before it starts (singers, duet parts) and while paused do sound.
    sfx.gate("sing", () => (this.state === "playing" ? performance.now() > this.soundGraceUntil : this.holdSounds));
    this.hud.hidden = !syncHudShown;
    this.hudTimer = window.setInterval(() => this.updateHud(), 250);
    void this.load();
    this.lastFrameAt = performance.now();
    this.raf = requestAnimationFrame(this.frame);
    this.watchdogTimer = window.setInterval(this.watchdog, WATCHDOG_MS);
  }

  unmount(): void {
    sfx.gate("sing", null);
    cancelAnimationFrame(this.raf);
    clearInterval(this.watchdogTimer);
    clearInterval(this.hudTimer);
    clearTimeout(this.menuButtonTimer);
    this.abort.abort();
    this.closePrompt();
    this.closeRemoteParts();
    this.resizeObs.disconnect();
    // Drops the decoded song (and ignores a decode still running).
    this.engine.release();
    this.background?.dispose();
    this.disposeScoring();
    for (const unsub of this.liveSubs) unsub();
    this.liveSubs = [];
    this.gameSong?.free();
    this.gameSong = null;
  }

  private async load(): Promise<void> {
    const t0 = performance.now();
    const lt = this.loadTimes;
    try {
      // The song loads while players join; the lanes follow once the singers are known.
      const singers = this.chooseSingers();
      // Local devices of the players' mics (no-op when already open).
      void this.mics.openAssigned();
      const song = await api.song(this.songId, this.abort.signal);
      lt.detailMs = performance.now() - t0;
      this.song = song;
      if (!song.playable || !song.media.audio?.url) throw new Error("This song cannot be played.");
      const timeline = buildTimeline(song.chart);
      this.timeline = timeline;
      let partsChosen = false;
      const lanes = singers.then((s) => {
        partsChosen = s.every((p) => p.part != null);
        return this.setSingers(s, timeline);
      });
      const gameSong = loadGameSong(song.txt_url, this.abort.signal);
      gameSong.then(() => (lt.chartMs = performance.now() - t0)).catch(() => {});
      // Background first so the video can buffer while the audio decodes.
      this.background = new Background(song, this.display);
      this.bgHost.append(this.background.el);
      this.background.onChange = () => this.updateHint();
      if (this.background.sync) {
        this.background.sync.onPresentedFrame = (f) => {
          this.stats.presentedDrift.push(f.driftMs);
          this.displayLeadMs = this.displayLeadMs * 0.9 + f.displayLeadMs * 0.1;
        };
      }
      if (this.state !== "joining") this.showCard(this.buildTitleCard(song, true));
      // Starts from the audio's head while the rest decodes (AudioEngine.load); the
      // song's length is known once the whole file is decoded (audioComplete).
      const fromMs = this.opts.fromMs ?? timeline.startMs;
      // The song's loudness gain, fixed for the whole song (Settings: Even out song volume).
      this.engine.setGain(songGain(song, settings.value.evenVolume));
      const audio = await this.engine.load(song.media.audio.url, {
        signal: this.abort.signal,
        fromMs,
        roughLengthMs: Math.max(timeline.lastNoteMs, timeline.endMs ?? 0),
        codec: song.audio_codec,
        quickStart: this.opts.quickStart,
      });
      this.audioStart = audio;
      lt.audioFetchMs = audio.fetchMs;
      lt.audioDecodeMs = audio.decodeMs;
      // From here on: players may still be joining for a while.
      this.engine.complete.then(
        () => this.audioComplete(t0),
        (e) => this.fail(e),
      );
      this.gameSong = await gameSong;
      await loadFonts();
      await lanes;
      if (this.abort.signal.aborted) return;
      const audioEnd = this.engine.durationMs;
      this.startMs = Math.max(0, Math.min(fromMs, audioEnd - 1000));
      this.chartEndMs = timeline.endMs && timeline.endMs > this.startMs ? timeline.endMs : Infinity;
      this.endMs = Math.min(audioEnd, this.opts.toMs ?? this.chartEndMs);
      this.renderer = new SingRenderer(this.canvas, timeline, this.players, this.startMs, this.shownEndMs());
      this.resizeObs.observe(this.canvas);
      this.renderer.resize();
      if (timeline.tracks.length > 1 && !this.opts.tracks && !partsChosen) {
        this.showCard(null);
        await this.chooseParts();
      }
      if (this.abort.signal.aborted) return;
      this.computeSpans();
      this.titleLoaded(song);
      lt.readyMs = performance.now() - t0;
      await this.start(this.startMs);
      lt.playingMs = performance.now() - t0;
    } catch (e) {
      this.fail(e);
    }
  }

  /** Who sings: given, else asked for (the prompt covers the screen until then), else the default. */
  private async chooseSingers(): Promise<Singer[]> {
    const prompt = this.opts.singers ? undefined : this.opts.askSingers?.();
    if (prompt) {
      this.state = "joining";
      this.prompt = prompt;
      this.overlay.append(prompt.el);
      const singers = await prompt.singers;
      this.closePrompt();
      if (this.state === "joining") this.state = "loading";
      this.cb.onSingers?.();
      // Still loading: the title card, as without the prompt.
      this.showCard(this.song && this.background ? this.buildTitleCard(this.song, true) : this.loadingCard());
      return singers;
    }
    this.showCard(this.loadingCard());
    return this.opts.singers ?? defaultSingers(this.mics);
  }

  private closePrompt(): void {
    this.prompt?.dispose();
    this.prompt?.el.remove();
    this.prompt = null;
  }

  private loadingCard(): HTMLElement {
    return h("div", "sing-loading", h("div", "spinner"), h("p", {}, "Loading song…"));
  }

  /** The singers' lanes: their pitch, and sprites decoded before the lanes are drawn. */
  private async setSingers(singers: Singer[], timeline: SongTimeline): Promise<void> {
    if (this.abort.signal.aborted) return;
    this.players = createPlayers(singers, timeline.tracks.length, this.opts.tracks);
    this.followLivePitch();
    const geckos = this.players.map((p) => p.gecko);
    // The results' poses are drawn meanwhile.
    void loadGeckos(geckos, ["idle", "triumph", "disappointed"]);
    await loadGeckos(geckos, ["listening", "singing", "streak", "asleep"]);
  }

  /** The whole audio file is decoded: the song's real end is known now. */
  private audioComplete(t0: number): void {
    if (this.abort.signal.aborted) return;
    this.loadTimes.audioCompleteMs = performance.now() - t0;
    this.loadTimes.audioFullDecodeMs = this.engine.handover?.fullDecodeMs;
    this.endMs = Math.min(this.engine.durationMs, this.opts.toMs ?? this.chartEndMs);
    this.renderer?.setEnd(this.shownEndMs());
  }

  /**
   * The end shown in the song overview and pause menu: the real end once known, else an
   * estimate from the chart (only for the first seconds, while the audio decodes).
   */
  private shownEndMs(): number {
    if (Number.isFinite(this.endMs)) return this.endMs;
    const t = this.timeline;
    return Math.max(this.startMs + 1000, (t?.lastNoteMs ?? 0) + 5000);
  }

  /** Loading or decoding failed: the error card (Esc goes back). */
  private fail(e: unknown): void {
    if (this.abort.signal.aborted || this.state === "error" || this.state === "finished") return;
    if (this.state === "joining") {
      this.closePrompt();
      this.cb.onSingers?.();
    }
    this.state = "error";
    this.engine.stop();
    this.background?.dispose();
    this.background = null;
    this.pauseMenu?.remove();
    this.pauseMenu = null;
    this.flagPrompt = null;
    this.pauseChip?.remove();
    this.pauseChip = null;
    this.partsPanel?.remove();
    this.partsPanel = null;
    this.closeRemoteParts();
    let msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && (e.name === "EncodingError" || /decode audio/i.test(e.message))) {
      msg = `The audio file “${this.song?.media.audio?.declared ?? ""}” is in a format the player can't decode.`;
    }
    this.showCard(
      h("div", "sing-error", h("h2", {}, "Can't play this song"), h("p", {}, msg), h("p", "key-hint", ...key("Esc", "Back", "back"))),
    );
  }

  // --- scoring ---------------------------------------------------------------------------

  /**
   * The pitch dot follows each player's mic from the moment the lanes can show (before the
   * song starts, through intros, breaks and restarts): frames as they arrive, not mapped to
   * song time and not delayed like scoring (sing/pitch-dot.ts).
   */
  private followLivePitch(): void {
    for (const p of this.players) {
      if (!p.micKey) continue;
      const live = new LivePitch(p.micKey.startsWith("local:") ? HOLD_LOCAL_MS : HOLD_PHONE_MS);
      p.livePitch = live;
      this.liveSubs.push(
        this.mics.subscribe(p.micKey, (frames) => {
          const now = performance.now();
          for (const f of frames) live.push(f.midi, now);
        }),
      );
    }
  }

  private disposeScoring(): void {
    for (const s of this.sources) s.dispose();
    this.sources = [];
    for (const sc of this.scoring) sc?.free();
    this.scoring = [];
  }

  /** Fresh scorers and mic subscriptions for a (re)start. */
  private setupScoring(): void {
    this.disposeScoring();
    this.renderer?.reset();
    const song = this.gameSong;
    const timeline = this.timeline;
    if (!song || !timeline) return;
    // Frames from before this (re)start must not reach the new scorers.
    const notBefore = this.mics.ctx.currentTime;
    this.scoring = this.players.map((p) => {
      p.sung = [];
      p.provisional = [];
      p.display = [];
      p.popups = [];
      p.lineResults = new Map();
      p.run = 0;
      p.score = null;
      p.pitchSource = null;
      const track = timeline.tracks[p.track];
      if (!p.micKey || !track) return null;
      const src = new MicPitchSource(this.mics, p.micKey, this.engine, notBefore);
      this.sources.push(src);
      p.pitchSource = src;
      p.score = 0;
      try {
        return new PlayerScoring(song, track.voice, track, {
          difficulty: p.difficulty,
          cents: p.cents,
          latencyMs: settings.mic(p.micKey).offsetMs,
          phone: !p.micKey.startsWith("local:"),
        });
      } catch (e) {
        console.error("scorer", e);
        p.score = null;
        return null;
      }
    });
  }

  private async start(fromMs: number): Promise<void> {
    this.setupScoring();
    this.practice = false;
    this.practiceTag.hidden = true;
    // The title card stays big until it has been readable (loading time counts), but
    // never into the first line's lead-in; then it settles into the corner label.
    const now = performance.now();
    const toLeadIn = (this.timeline?.firstNoteMs ?? Infinity) - fromMs - TITLE_LEAD_IN_MS;
    const big = Math.min(TITLE_READ_MS - (now - this.titleShownAt), toLeadIn);
    this.titleUntil = big >= TITLE_MIN_MS ? now + big : now;
    const at = this.opts.startAt ? await this.opts.startAt(this) : undefined;
    if (this.abort.signal.aborted) return;
    await this.engine.play(fromMs, at);
    this.state = "playing";
    this.holdSounds = false;
    this.updateHint();
  }

  // --- duet parts ------------------------------------------------------------------------

  /**
   * Duets: who sings which voice, unless everybody chose on their phone. What they chose is
   * filled in, the others fill up the voices; ←/→ changes, as do the phones, Enter starts.
   */
  private chooseParts(): Promise<void> {
    this.state = "parts";
    this.partsIndex = 0;
    return new Promise((resolve) => {
      this.partsResolve = () => {
        this.partsPanel?.remove();
        this.partsPanel = null;
        this.partsResolve = null;
        this.closeRemoteParts();
        this.renderer?.resize(); // lyric panels depend on the voices in use
        resolve();
      };
      const singers = this.players.flatMap((p) => (p.micKey ? [{ mic_key: p.micKey, part: p.track }] : []));
      this.remoteParts =
        this.cb.remoteParts?.(this.voiceNames(), singers, ({ mic_key, part }) => {
          const p = this.players.find((x) => x.micKey === mic_key);
          if (!p || !this.partsPanel || !this.timeline?.tracks[part]) return;
          p.track = part;
          this.renderParts();
        }) ?? null;
      this.renderParts();
    });
  }

  private voiceNames(): string[] {
    return (this.timeline?.tracks ?? []).map((t, i) => t.name?.trim() || `Voice ${i + 1}`);
  }

  private closeRemoteParts(): void {
    this.remoteParts?.close();
    this.remoteParts = null;
  }

  private renderParts(): void {
    const voices = this.voiceNames();
    const panel = h(
      "div",
      "parts-panel",
      h("p", "pause-label", "Duet"),
      h("p", "parts-title", "Who sings which part?"),
      h(
        "ul",
        "menu-list parts-list",
        this.players.map((p, i) =>
          h(
            "li",
            { class: `menu-item parts-row${i === this.partsIndex ? " focused" : ""}`, style: `--player:${p.color}`, "data-sfx": "none" },
            h("span", "parts-player", p.name),
            h(
              "span",
              "parts-voice",
              h("button", { class: "arrow", tabindex: -1, onclick: () => this.changePart(i, -1) }, "‹"),
              h("span", {}, voices[p.track]),
              h("button", { class: "arrow", tabindex: -1, onclick: () => this.changePart(i, 1) }, "›"),
            ),
          ),
        ),
      ),
      h("div", "parts-foot", goButton("Enter", "Start song", "confirm"), h("span", {}, "Phones can change their part, too")),
      h("p", "key-hint", ...key("↑↓", "Player"), ...key("←→", "Change part"), ...key("Esc", "Back", "back")),
    );
    const wrap = h("div", "pause-menu", panel);
    this.partsPanel?.replaceWith(wrap);
    if (!this.partsPanel) this.overlay.append(wrap);
    this.partsPanel = wrap;
  }

  private changePart(i: number, dir: number): void {
    const n = this.timeline?.tracks.length ?? 1;
    const p = this.players[i];
    if (!p) return;
    p.track = (p.track + dir + n) % n;
    this.partsIndex = i;
    if (p.micKey) this.remoteParts?.change({ mic_key: p.micKey, part: p.track });
    this.renderParts();
  }

  // --- title card, frame loop ------------------------------------------------------------

  private buildTitleCard(song: SongDetail, loading: boolean): HTMLElement {
    // One quiet line under the title: year, language and the song's version tags ("Duet",
    // "Live"; the language and length tags only tell same-song charts apart in lists).
    const meta = [song.year, song.languages.join(", "), ...tagTexts(song, ["language", "length"])].filter(Boolean).join(" · ");
    const coverUrl = song.media.cover?.available ? song.media.cover.url : null;
    return h(
      "div",
      "title-card",
      coverUrl ? h("img", { src: coverUrl, alt: "", class: "title-cover" }) : null,
      h(
        "div",
        "title-text",
        h("p", "title-artist", artistOf(song)),
        h("h1", "title-name", shownTitle(song)),
        meta ? h("p", "title-meta", meta) : null,
        this.background?.videoProblem ? h("p", "title-note", this.background.videoProblem) : null,
        loading ? h("p", "title-loading", h("span", "spinner small"), " Loading…") : null,
      ),
    );
  }

  /**
   * Loading is done: the title card loses its "Loading…" line in place (a new card would
   * strike its neon sign on a second time); after the duet panel a fresh card is shown.
   */
  private titleLoaded(song: SongDetail): void {
    const card = this.titleCard;
    if (!card?.classList.contains("title-card") || !card.isConnected) {
      this.showCard(this.buildTitleCard(song, false));
      return;
    }
    card.querySelector(".title-loading")?.remove();
    const problem = this.background?.videoProblem;
    if (problem && !card.querySelector(".title-note")) card.querySelector(".title-text")?.append(h("p", "title-note", problem));
  }

  private showCard(card: HTMLElement | null): void {
    const wasTitle = !!this.titleCard?.classList.contains("title-card");
    this.titleCard?.remove();
    this.titleCard = card;
    if (card?.classList.contains("title-card") && !wasTitle) {
      this.titleShownAt = performance.now();
      this.signSound(card);
    }
    if (card) this.overlay.append(card);
    this.cornerLabel?.remove();
    this.cornerLabel = null;
  }

  /**
   * The neon "connect" buzz as the title sign strikes on (styles/sing.css `tube-strike`: the
   * first strike is at delay + 22 % of the duration; the ping lands on the final lit
   * step). Interface sounds are otherwise blocked on this screen (the mics would hear
   * them); this one plays only while no note is near: before playback, or with the next
   * note more than 2 s away, so it can never be scored.
   */
  private signSound(card: HTMLElement): void {
    const fx = settings.value.effects;
    const delay = fx === "full" ? 350 + 0.22 * 900 : fx === "subtle" ? 250 + 0.22 * 700 : 0;
    window.setTimeout(() => {
      if (this.titleCard !== card || card.classList.contains("fade-out") || this.abort.signal.aborted) return;
      if (this.state === "playing") {
        const t = this.engine.songTimeMs();
        const next = this.sungSpans.find((sp) => sp[1] > t);
        if (next && next[0] - t < 2000) return;
      } else if (this.state !== "loading") return;
      sfx.playDespite("sing", "connect");
    }, delay);
  }

  /**
   * Small, quiet one-line label above the lanes for the rest of the song (never over notes
   * or lyrics): plain text "Title – Artist · Duet · Live" (songLine), no chips.
   */
  private buildCornerLabel(song: SongDetail): HTMLElement {
    const title = shownTitle(song);
    return h("div", "title-corner", h("span", "title-corner-name", title), h("span", "title-corner-artist", songLine(song).slice(title.length)));
  }

  private frame = (now: number): void => {
    this.raf = requestAnimationFrame(this.frame);
    this.lastFrameAt = performance.now();
    const dt = this.lastFrame ? now - this.lastFrame : 0;
    this.lastFrame = now;
    if (dt > 0) this.stats.frameTimes.push(dt);
    this.background?.update(now);
    const sync = this.background?.sync;
    if (sync && this.engine.playing && Number.isFinite(sync.controllerDriftMs)) {
      this.stats.controllerDrift.push(sync.controllerDriftMs);
    }
    this.step(now, true);
    this.onFrame?.(now, dt);
  };

  /**
   * Frames stalled: a minimised or hidden window gets (almost) no animation frames (the
   * compositor withholds them; docs/performance.md), but timers keep running. Scoring and
   * the end of the song then run from here, without drawing, so scores stay current and
   * a song that ends while hidden goes to the results.
   */
  private watchdog = (): void => {
    const now = performance.now();
    if (now - this.lastFrameAt < STALL_MS) return;
    this.stalledSteps++;
    this.step(now, false);
  };

  /** Scoring, drawing (from animation frames only) and the end-of-song check. */
  private step(now: number, draw: boolean): void {
    // Scoring runs on the audio clock; frames keep arriving while paused (they belong
    // to the time before the pause) but time only advances while playing.
    const songNow = this.state === "playing" && this.engine.playing ? this.engine.songTimeMs(now) : null;
    // The moment this frame will be on screen, like the video frames (lanes, lyrics, sung bars).
    const displayT = this.display.songTimeMs(now + this.displayLeadMs);
    this.players.forEach((p, i) => {
      this.scoring[i]?.update(p, songNow, now, displayT);
      // Mic indicators work in every state, so players can find their lane by humming.
      p.mic = micIndicator(this.mics, p.micKey, p.mic, now);
    });
    if (draw && this.renderer) {
      // The pitch dot: not behind the pause menu or the duet parts panel.
      this.renderer.showDots = settings.value.pitchDot && !this.pauseMenu && !this.partsPanel && this.state !== "error";
      this.renderer.draw(displayT);
      this.stats.drawMs.push(this.renderer.lastDrawMs);
    }
    if (this.state === "playing") {
      if (this.titleCard && now > this.titleUntil) this.fadeOutCard();
      const audioT = this.engine.songTimeMs(now);
      if (audioT >= this.endMs - 5 || (!this.engine.playing && audioT >= this.engine.durationMs - 5)) {
        this.finish(true, false);
      }
      this.updateHintThrottled(audioT);
    }
  }

  /**
   * The big title card switches off where it is (its sign goes dark, then it fades) and a
   * small label fades in at its own place above the lanes (styles/sing.css).
   */
  private fadeOutCard(): void {
    const card = this.titleCard;
    if (!card || card.classList.contains("fade-out")) return;
    card.classList.add("fade-out");
    window.setTimeout(() => card.remove(), 1000);
    this.titleCard = null;
    if (!card.classList.contains("title-card") || !this.song) return;
    this.cornerLabel?.remove();
    this.cornerLabel = this.buildCornerLabel(this.song);
    this.topLeft.prepend(this.cornerLabel);
  }

  // --- moving through the song -----------------------------------------------------------

  private computeSpans(): void {
    const used = new Set(this.players.map((p) => p.track));
    if (used.size === 0) used.add(0);
    const notes: [number, number][] = [];
    this.timeline?.tracks.forEach((t, i) => {
      if (!used.has(i)) return;
      for (const l of t.lines) for (const n of l.notes) notes.push([n.startMs, n.endMs]);
    });
    notes.sort((a, b) => a[0] - b[0]);
    const spans: [number, number][] = [];
    for (const n of notes) {
      const last = spans[spans.length - 1];
      if (last && n[0] <= last[1]) last[1] = Math.max(last[1], n[1]);
      else spans.push([n[0], n[1]]);
    }
    this.sungSpans = spans;
  }

  /**
   * What Enter skips now (sing/skip.ts): a long intro or break (to 3 s before the next
   * note), or the outro (more than 10 s left, 2.5 s after the last note of every voice).
   * The outro needs the song's end: #END, else the decoded audio's end (not known while
   * the audio still decodes; the chart's estimate is only good enough for display).
   */
  skipOffer(t = this.engine.songTimeMs()): SkipOffer | null {
    if (this.state !== "playing" || !this.timeline) return null;
    return skipOffer(t, this.sungSpans, this.timeline.firstNoteMs, this.timeline.lastNoteMs, this.endMs);
  }

  private hintShown: string | null = null;
  private updateHintThrottled(t: number): void {
    if ((this.skipOffer(t)?.kind ?? null) !== this.hintShown) this.updateHint();
  }

  private updateHint(): void {
    const offer = this.skipOffer();
    this.hintShown = offer?.kind ?? null;
    this.hint.replaceChildren();
    if (offer) this.hint.append(key("Enter", `Skip ${offer.kind}`, "confirm")[0]);
    this.hint.classList.toggle("visible", !!offer);
  }

  /**
   * Jumps over a long instrumental pause (no notes are skipped, so scoring is unaffected),
   * or skips the outro: the song ends as if it had played to its end (nothing is left to
   * sing, so the scores are final).
   */
  private skipPause(): void {
    const offer = this.skipOffer();
    if (!offer) return;
    if (offer.kind === "outro") {
      this.finish(true, false);
      return;
    }
    void this.engine.seek(offer.toMs);
    this.fadeOutCard();
    this.updateHint();
  }

  /**
   * Free seeking (practice). Forward: the scorer decides the jumped-over beats as not
   * sung when it advances to the new time. Backward: beats already decided reject the
   * frames of the replay (they are older than the scorer's horizon), so nothing scores
   * twice. Either way the run no longer counts for highscores.
   */
  seekBy(deltaMs: number): void {
    if (this.state !== "playing") return;
    const t = this.engine.songTimeMs();
    const target = Math.max(this.startMs, Math.min(this.endMs - 1000, t + deltaMs));
    this.practice = true;
    this.practiceTag.hidden = false;
    void this.engine.seek(target);
    // Sung bars after the new position would be drawn over the replay.
    if (target < t) for (const sc of this.scoring) sc?.display.clearAfter(target);
    this.fadeOutCard();
    this.updateHint();
  }

  private finish(completed: boolean, early: boolean): void {
    if (this.state === "finished") return;
    this.state = "finished";
    this.engine.pause();
    if (!this.song) return;
    const tracks = this.timeline?.tracks ?? [];
    const duet = tracks.length > 1;
    const players: PlayerResult[] = this.players.map((p, i) => {
      const sc = this.scoring[i];
      const track = tracks[p.track];
      let lineCount = 0;
      try {
        lineCount = track && this.gameSong ? this.gameSong.voice(track.voice).lines.length : 0;
      } catch {
        // no such voice
      }
      return {
        name: p.name,
        color: p.color,
        difficulty: p.difficulty,
        cents: p.cents,
        voice: duet && track ? track.voice : null,
        voiceName: duet ? (track?.name ?? null) : null,
        summary: sc ? sc.finish() : null,
        lines: sc ? [...sc.lines] : [],
        lineCount,
        slot: p.slot,
        gecko: p.gecko,
        voicedShare: sc ? sc.voicedShare() : null,
      };
    });
    this.cb.onFinished({ song: this.song, players, completed, practice: this.practice, finishedEarly: early });
  }

  // --- pause menu ------------------------------------------------------------------------

  private static readonly PAUSE_ITEMS = ["Resume", "Restart", "Finish song", "Something's wrong", "Quit to song select"] as const;

  /** Pauses playback; `menu`: open the pause menu, else only show the small paused chip. */
  private pause(menu: boolean): void {
    this.menuButton.classList.remove("visible");
    if (this.state === "playing") {
      this.engine.pause();
      this.state = "paused";
    }
    if (this.state !== "paused") return;
    this.pauseChip?.remove();
    this.pauseChip = null;
    if (!menu) {
      if (!this.pauseMenu) {
        this.pauseChip = h(
          "div",
          "pause-chip",
          h("span", "pause-chip-icon"),
          h("strong", {}, "Paused"),
          h("span", "pause-chip-keys", ...key("Space", "Resume", " "), ...key("Esc", "Menu", "back")),
        );
        this.overlay.append(this.pauseChip);
      }
      this.updateHint();
      return;
    }
    if (this.pauseMenu) return;
    this.pauseIndex = 0;
    const t = this.engine.songTimeMs();
    this.pauseMenu = h(
      "div",
      "pause-menu",
      h(
        "div",
        "pause-panel",
        h("h2", "pause-title", "Paused"),
        h("p", "pause-song", this.song ? songLine(this.song) : ""),
        h("p", "pause-time", `${formatTime(t - this.startMs)} / ${formatTime(this.shownEndMs() - this.startMs)}`),
        h(
          "ul",
          "menu-list",
          SingScreen.PAUSE_ITEMS.map((label, i) =>
            h("li", { class: "menu-item", "data-i": i, onclick: () => this.choosePause(i) }, label),
          ),
        ),
        h("p", "key-hint", ...key("↑↓", "Choose"), ...key("Enter", "Select", "confirm"), ...key("Esc", "Resume", "back")),
      ),
    );
    this.overlay.append(this.pauseMenu);
    this.renderPause();
    this.updateHint();
  }

  private resume(): void {
    this.pauseMenu?.remove();
    this.pauseMenu = null;
    this.flagPrompt = null;
    this.pauseChip?.remove();
    this.pauseChip = null;
    if (this.state !== "paused") return;
    // The menu's sound for resuming may start if nothing is sung right there.
    this.soundGraceUntil = this.quietAt(this.engine.songTimeMs()) ? performance.now() + 150 : 0;
    this.state = "playing";
    void this.engine.play();
  }

  /** No note sounds at song time `t` or starts within MENU_SOUND_CLEAR_MS after it. */
  private quietAt(t: number): boolean {
    const next = this.sungSpans.find((sp) => sp[1] > t);
    return !next || next[0] - t > MENU_SOUND_CLEAR_MS;
  }

  /** The interface sound for the input just handled (main.ts asks after `handleInput`). */
  inputSound(): SoundName | null | undefined {
    const s = this.sound;
    this.sound = undefined;
    return s;
  }

  private renderPause(): void {
    this.pauseMenu?.querySelectorAll(".menu-item").forEach((el, i) => el.classList.toggle("focused", i === this.pauseIndex));
  }

  /** Flags the song where it is paused; the menu is there again afterwards. */
  private flagSong(): void {
    const menu = this.pauseMenu;
    if (!menu || !this.song || !this.cb.flag) return;
    this.flagPrompt = this.cb.flag(this.song, this.engine.songTimeMs(), () => {
      this.flagPrompt = null;
      menu.classList.remove("covered");
      const item = menu.querySelectorAll(".menu-item")[SingScreen.PAUSE_ITEMS.indexOf("Something's wrong")];
      item.textContent = "✓ Flagged";
      this.pauseIndex = 0;
      this.renderPause();
    });
    menu.classList.add("covered");
    menu.append(this.flagPrompt.el);
  }

  private choosePause(i: number): void {
    if (SingScreen.PAUSE_ITEMS[i] === "Something's wrong") return this.flagSong();
    this.pauseMenu?.remove();
    this.pauseMenu = null;
    this.flagPrompt = null;
    this.pauseChip?.remove();
    this.pauseChip = null;
    switch (SingScreen.PAUSE_ITEMS[i]) {
      case "Resume":
        this.state = "paused";
        this.resume();
        break;
      case "Restart":
        this.holdSounds = !this.quietAt(this.startMs);
        this.showCard(this.song ? this.buildTitleCard(this.song, false) : null);
        void this.start(this.startMs);
        break;
      case "Finish song":
        // Results with the scores as they stand (the rest of the song counts as not sung).
        this.state = "playing";
        this.finish(true, true);
        break;
      default:
        this.state = "finished";
        this.engine.stop();
        this.cb.onQuit();
    }
  }

  handleInput(e: InputEvent): boolean {
    this.sound = undefined;
    if (e.action === "debug") {
      syncHudShown = !syncHudShown;
      this.hud.hidden = !syncHudShown;
      return true;
    }
    const items = SingScreen.PAUSE_ITEMS.length;
    switch (this.state) {
      case "joining":
        if (this.prompt?.handleInput(e)) {
          this.sound = this.prompt?.sound;
          return true;
        }
        if (e.action !== "back") return false;
        this.state = "finished";
        this.abort.abort();
        this.cb.onQuit();
        return true;
      case "loading":
      case "error":
        if (e.action === "back") {
          this.state = "finished";
          this.cb.onQuit();
          return true;
        }
        return false;
      case "parts":
        if (e.action === "up") this.partsIndex = (this.partsIndex + this.players.length - 1) % this.players.length;
        else if (e.action === "down") this.partsIndex = (this.partsIndex + 1) % this.players.length;
        else if (e.action === "left" || e.action === "right") {
          this.changePart(this.partsIndex, e.action === "left" ? -1 : 1);
          return true;
        } else if (e.action === "confirm") {
          this.partsResolve?.();
          return true;
        } else if (e.action === "back") {
          this.state = "finished";
          this.abort.abort();
          this.cb.onQuit();
          return true;
        } else return false;
        this.renderParts();
        return true;
      case "playing":
        // Space: pause in place (small chip); Esc/F10: pause menu.
        if (e.text === " ") this.pause(false);
        else if (e.action === "back" || e.action === "menu") {
          this.pause(true);
          this.sound = "confirm"; // the menu opens
        } else if (e.action === "confirm") this.skipPause();
        else if (e.action === "left" || e.action === "right") this.seekBy(e.action === "left" ? -SEEK_STEP_MS : SEEK_STEP_MS);
        else return false;
        return true;
      case "paused":
        if (!this.pauseMenu) {
          // Quick pause: Space (or Enter) resumes, Esc/F10 opens the menu.
          if (e.text === " " || e.action === "confirm") this.resume();
          else if (e.action === "back" || e.action === "menu") {
            this.pause(true);
            this.sound = "confirm";
          } else return false;
          return true;
        }
        if (this.flagPrompt) {
          const prompt = this.flagPrompt;
          prompt.handleInput(e);
          this.sound = prompt.sound;
          return true;
        }
        if (e.action === "up") this.pauseIndex = (this.pauseIndex + items - 1) % items;
        else if (e.action === "down") this.pauseIndex = (this.pauseIndex + 1) % items;
        else if (e.action === "confirm") {
          this.choosePause(this.pauseIndex);
          return true;
        } else if (e.action === "back" || e.action === "menu" || e.text === " ") {
          this.sound = "back"; // closes the menu (Resume)
          this.choosePause(0);
          return true;
        } else return false;
        this.renderPause();
        return true;
      default:
        return false;
    }
  }

  private updateHud(): void {
    if (this.hud.hidden) return;
    const f = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "–");
    const ft = summarize(this.stats.frameTimes.values());
    const pd = summarize(this.stats.presentedDrift.values());
    const cd = summarize(this.stats.controllerDrift.values());
    const dm = summarize(this.stats.drawMs.values());
    const sync = this.background?.sync;
    const v = this.background?.video;
    const q = v?.getVideoPlaybackQuality();
    const lat = this.engine.latency();
    const micLines = this.players.map((p, i) => {
      const sc = this.scoring[i];
      if (!sc || !p.micKey) return `P${i + 1}       no mic`;
      const fr = sc.summary().frames;
      return `P${i + 1}       ${p.mic.label.slice(0, 28)}  offset ${settings.mic(p.micKey).offsetMs} ms  frames ok ${fr.accepted}  late ${fr.too_late}`;
    });
    this.hud.textContent = [
      `song     ${f(this.engine.songTimeMs() / 1000, 2)} s   A/V offset ${settings.value.avOffsetMs} ms   ${this.state}${this.practice ? " (practice)" : ""}`,
      `frames   ${f(1000 / ft.mean)} fps   p50 ${f(ft.p50, 2)}  p99 ${f(ft.p99, 2)}  max ${f(ft.max)} ms`,
      `drift    presented avg ${f(pd.mean)}  [${f(pd.min)}, ${f(pd.max)}] ms`,
      `         ctl avg ${f(cd.mean)}  max|${f(cd.maxAbs)}| ms`,
      `video    ${this.background?.kind ?? "–"}  rate ${f(v?.playbackRate ?? NaN, 3)}  nudges ${sync?.rateNudges ?? 0}  seeks ${sync?.hardSeeks ?? 0}  dropped ${q?.droppedVideoFrames ?? "–"}/${q?.totalVideoFrames ?? "–"}`,
      `audio    out ${f(lat.outputLatencyMs)}  base ${f(lat.baseLatencyMs)}  pipeline ${f(lat.measuredPipelineMs)} ms`,
      `draw     p50 ${f(dm.p50, 2)}  p99 ${f(dm.p99, 2)} ms   lead ${f(this.displayLeadMs)} ms`,
      ...micLines,
    ].join("\n");
  }
}
