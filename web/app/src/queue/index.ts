/**
 * The party song queue in the game UI. Self-contained: main.ts installs it and calls the
 * three song hooks; everything else (song select card and keys, queue manager, results
 * hand-off, live lane scores for the phones, pushing the queue settings and the seats
 * (which phone is which player, which are switched off) to the server) happens here.
 *
 * Songs can be flagged ("Something's wrong", flag-panel.ts) also with the queue switched off.
 *
 * Keys (Ctrl+letter, see input.ts): Ctrl+A adds the focused song, Ctrl+N sings the next
 * queued song (song select and results), Ctrl+L opens the queue list.
 */
import { exposeForAutomation } from "@ultragecko/pitch/automation.ts";
import { shownTitle, songLine, type LaneReport, type PartOf, type QueueConfig, type QueueEntry, type SeatReport, type Tagged } from "@ultragecko/pitch/queue.ts";
import type { SongSummary } from "../api";
import type { InputEvent } from "../input";
import { addInputLayer, type Screen } from "../screens/screen";
import { SingScreen, type RemoteParts, type SingerPrompt } from "../screens/sing";
import { mics } from "../mics/manager";
import { settings } from "../settings";
import { knownSingers } from "../sing/singers";
import { refuse } from "../theme/ui-sounds";
import { QueueApiError, QueueClient } from "./client";
import { attachFlagging, FlagPanel } from "./flag-panel";
import { Handoff } from "./handoff";
import { QueueIndicator, QueueManager, type QueuePreview } from "./indicator";
import { JoinPanel } from "./join-panel";
import "./queue.css";

/** What the queue needs from the app. */
export interface QueueApp {
  readonly current: Screen | null;
  readonly select: Screen & QueuePreview & { focused(): SongSummary | null };
  /** Starts singing a queued song (`auto`: after the results screen's countdown). */
  singQueued(entry: QueueEntry, auto?: boolean): void;
}

export const queue = new QueueClient();
let installed: QueueApp | null = null;
/** Switched-off phones the server takes (crates/server/src/queue/mod.rs `MAX_INACTIVE`). */
const MAX_INACTIVE = 256;
let lastLanes = "";
let lastSeats: string | null = null;
let seatsTimer: number | undefined;

function enabled(): boolean {
  return settings.value.queueEnabled;
}

/** Wires the queue into the app (not used by tools such as the sync check). */
export function installQueue(app: QueueApp): void {
  installed = app;
  queue.start();
  // Nothing plays right after (re)start: a song still marked as playing was interrupted
  // (UI reload or crash), so it goes back to the front of the queue.
  void queue.stopped(true).catch((e: unknown) => console.error("queue", e));
  syncConfig();
  settings.subscribe(() => syncConfig());
  pushSeats();
  settings.subscribe(() => {
    window.clearTimeout(seatsTimer);
    seatsTimer = window.setTimeout(pushSeats, 300);
  });

  const manager = new QueueManager(queue, (e) => app.singQueued(e), app.select);
  const indicator = new QueueIndicator(
    queue,
    () => {
      if (enabled()) manager.show();
    },
    () => singNext(app),
  );
  const applyVisible = () => {
    indicator.visible = enabled();
    app.select.el.classList.toggle("has-queue", enabled());
    if (!enabled() && manager.open) manager.close();
  };
  applyVisible();
  settings.subscribe(applyVisible);
  app.select.el.append(indicator.el, manager.el);
  new ResizeObserver(() => {
    app.select.el.style.setProperty("--queue-card-h", `${indicator.el.offsetHeight}px`);
  }).observe(indicator.el);

  // Song select sees queue keys first; the manager overlay takes all input while open.
  const select = app.select;
  let viaManager = false;
  addInputLayer(select, {
    handleInput: (e: InputEvent) => {
      viaManager = manager.open;
      if (manager.open) return manager.handleInput(e);
      if (!enabled()) return false;
      switch (e.action) {
        case "queueOpen":
          manager.show();
          return true;
        case "queueNext":
          singNext(app);
          return true;
        case "queueAdd":
          void addFocused(select.focused(), indicator);
          return true;
        default:
          return false;
      }
    },
    inputSound: () => (viaManager ? manager.sound : undefined),
  });

  // Live lanes for the phones' "now playing" header (name, colour, score).
  window.setInterval(() => {
    const cur = app.current;
    if (!(cur instanceof SingScreen) || !queue.view?.now_playing) return;
    const lanes: LaneReport[] = cur.players.map((p) => ({
      player: p.slot + 1,
      name: p.name,
      color: p.color,
      score: p.score === null ? null : Math.round(p.score),
      gecko: p.gecko,
      mic_key: p.micKey,
    }));
    const key = JSON.stringify(lanes);
    if (key === lastLanes) return;
    lastLanes = key;
    void queue.lanes(lanes).catch(() => {});
  }, 1000);

  exposeForAutomation("ugQueue", queue);
}

function syncConfig(): void {
  const s = settings.value;
  const want: QueueConfig = {
    enabled: s.queueEnabled,
    auto_advance: s.queueAutoAdvance,
    max_per_guest: s.queueSlots,
  };
  const have = queue.view?.config;
  if (have && have.enabled === want.enabled && have.auto_advance === want.auto_advance && have.max_per_guest === want.max_per_guest) {
    return;
  }
  void queue.config(want).catch((e: unknown) => console.error("queue config", e));
}

/**
 * Tells the phones, through the server, which player they are ("Player 2") and
 * whether they are switched on. From the settings, not from who is connected: a phone that
 * comes back must not hear that it is on when it was switched off.
 */
function pushSeats(): void {
  const phones = Object.entries(settings.value.mics).filter(([key]) => key.startsWith("phone:"));
  // Only who sings every song has a place before a song: the others get one when they join.
  const seats: SeatReport[] = phones.flatMap(([key, m]) => (m.place !== null ? [{ player: m.place + 1, mic_key: key }] : []));
  const inactive = phones.flatMap(([key, m]) => (m.player ? [] : [key])).slice(-MAX_INACTIVE);
  const key = JSON.stringify([seats, inactive]);
  if (key === lastSeats) return;
  lastSeats = key;
  // On failure, forget it so the next settings change (or reload) tries again.
  void queue.seats(seats, inactive).catch(() => {
    if (lastSeats === key) lastSeats = null;
  });
}

function singNext(app: QueueApp): void {
  const next = queue.next();
  if (next) app.singQueued(next);
  else refuse(); // the queue is empty
}

async function addFocused(song: SongSummary | null, indicator: QueueIndicator): Promise<void> {
  if (!song) {
    refuse();
    return;
  }
  if (!song.playable) {
    refuse();
    indicator.flash("This song can't be played", "error");
    return;
  }
  try {
    await queue.add(song.id);
    indicator.flash(`Added: ${shownTitle(song)}`);
  } catch (e) {
    refuse(); // e.g. already queued, or the guest limit (the answer comes after the key's ping)
    indicator.flash(e instanceof QueueApiError ? e.message.charAt(0).toUpperCase() + e.message.slice(1) : String(e), "error");
  }
}

// --- hooks called by main.ts -------------------------------------------------------------

/**
 * The opt-in overlay for a song; undefined when nobody is asked: only players who sing every song could, or no
 * player is connected (or the queue is not in use, as in tools).
 */
export function queueSingerPrompt(songId: string, entryId: number | undefined, auto: boolean): (() => SingerPrompt) | undefined {
  if (!installed || knownSingers(mics())) return undefined;
  return () => new JoinPanel(queue, mics(), songId, entryId, auto);
}

/**
 * A song starts singing (`entryId`: it was started from the queue). The client sends its
 * commands one at a time, in order, so a quick quit (Esc while loading) can never reach the
 * server before this start and leave a stale "now playing" on the phones.
 */
export function queueSongStarted(songId: string, entryId?: number): void {
  if (!installed) return;
  lastLanes = "";
  void queue
    .playing(songId, entryId)
    // Its guest took it out of the queue while the singers were joining.
    .catch((e: unknown) => (e instanceof QueueApiError && e.status === 404 && entryId !== undefined ? queue.playing(songId) : Promise.reject(e)))
    .catch((e: unknown) => console.error("queue", e));
}

/**
 * While the game asks who sings which part of a duet, phones can change theirs too:
 * `onChange` has every part a phone changed.
 */
export function queueParts(voices: string[], singers: PartOf[], onChange: (p: PartOf) => void): RemoteParts {
  const failed = (e: unknown) => console.error("queue parts", e);
  const known = new Map(singers.map((s) => [s.mic_key, s.part]));
  let closed = !installed;
  let unsub = () => {};
  if (!closed) {
    void queue
      .openParts(voices.map((v) => v.slice(0, 40)), singers)
      .then(() => {
        if (closed) return;
        unsub = queue.subscribe((v) => {
          for (const s of v.now_playing?.parts?.singers ?? []) {
            if (known.get(s.mic_key) === s.part) continue;
            known.set(s.mic_key, s.part);
            onChange(s);
          }
        });
      })
      .catch(failed);
  }
  return {
    change(s) {
      if (closed) return;
      known.set(s.mic_key, s.part);
      void queue.setPart(s.mic_key, s.part).catch(failed);
    },
    close() {
      if (closed) return;
      closed = true;
      unsub();
      void queue.closeParts().catch(failed);
    },
  };
}

/** The song ended: finished, finished early or quit (sent after the start, see above). */
export function queueSongEnded(): void {
  if (!installed) return;
  void queue.stopped(false).catch((e: unknown) => console.error("queue", e));
}

/**
 * Adds the "next in the queue" hand-off (with auto-advance countdown) to a results screen, and
 * Ctrl+E to flag the song just sung.
 */
export function queueHandoff(results: Screen, song: { id: string } & Tagged): void {
  const app = installed;
  if (!app) return;
  const handoff = enabled() ? new Handoff(queue, settings.value.queueAutoAdvance, (e, auto) => app.singQueued(e, auto)) : null;
  handoff?.attach(results);
  // Above the hand-off: the panel takes every key, and opening it stops the countdown.
  attachFlagging(results, queue, { id: song.id, line: songLine(song) }, () => handoff?.cancel());
}

/** The pause menu's "Something's wrong": flags the song at `atMs`, then asks what it is. */
export function queueFlagPanel(song: { id: string } & Tagged, atMs: number, onClose: () => void): FlagPanel {
  return new FlagPanel(queue, { id: song.id, line: songLine(song), atMs }, onClose);
}
