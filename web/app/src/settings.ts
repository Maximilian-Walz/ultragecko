/**
 * Global settings store.
 *
 * Persisted on the server (`/api/v1/settings`, a JSON file in the data directory) rather than
 * in localStorage: the shell starts the server on a free port, and localStorage is per origin
 * (port included), so it would forget everything whenever the port changes. The server also
 * is where later features (mic assignment, remote UIs) will need the same values.
 *
 * The UI owns the schema: unknown keys are kept (except RETIRED_KEYS), missing or invalid ones
 * get defaults.
 *
 * Saving is only allowed after a successful load: if the GET fails, the game runs on defaults
 * but never writes them over the file (mic offsets and calibrations would be lost); the
 * failure is reported (`problem`) with a retry. Saves are serialised: one PUT at a time, each
 * sending the latest state, so the last change always wins.
 */
import { parseAvatar } from "@ultragecko/pitch/gecko/avatar.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import { api } from "./api";

export type Difficulty = "easy" | "medium" | "hard";
export const DIFFICULTIES: Difficulty[] = ["easy", "medium", "hard"];
export const DIFF_LABEL: Record<Difficulty, string> = { easy: "Easy", medium: "Medium", hard: "Hard" };

/** Precise difficulty: how far (cents) a sung note may be from the target, chosen in steps. */
export const CENTS_STEP = 25;
export const CENTS_MAX = 250;
/** The limit in cents that the levels come to (crates/core `Difficulty::tolerance`, plus the half semitone of its rounding). */
export const LEVEL_CENTS: Record<Difficulty, number> = { easy: 250, medium: 150, hard: 50 };

/** How strictly a player's pitch is judged: a level, or (not null) a limit in cents in its place. */
export interface Strictness {
  difficulty: Difficulty;
  cents: number | null;
}

/** "Medium", or "±75 cents". */
export function strictnessLabel(s: { difficulty: Difficulty; cents?: number | null }): string {
  return s.cents != null ? `±${s.cents} cents` : DIFF_LABEL[s.difficulty];
}

/** Animated effects (menus, results, sing screen extras); never over the lyric line. */
export type EffectsLevel = "off" | "subtle" | "full";
/** Interface sounds (menus only; silent while singing and calibrating). */
export type SoundLevel = "off" | "subtle" | "normal";
const EFFECTS: EffectsLevel[] = ["off", "subtle", "full"];
const SOUNDS: SoundLevel[] = ["off", "subtle", "normal"];

/**
 * Which channels of a stereo input device are mics: "L" or "R" (one mic; most stereo
 * inputs carry the same signal twice) or "both" (two mics, e.g. a karaoke receiver with
 * two wireless mics on Left and Right).
 */
export type MicChannels = "L" | "R" | "both";
const CHANNELS: MicChannels[] = ["L", "R", "both"];

/** Singers of one song at most (the places). */
export const MAX_SINGERS = 9;

/** Result of the last automatic latency calibration of a mic. */
export interface CalibrationRecord {
  offsetMs: number;
  spreadMs: number;
  heard: number;
  total: number;
  /** Unix ms. */
  at: number;
}

/**
 * Remembered per microphone (keyed by its stable mic key: a local device's name and
 * channel, or a phone's device id), so a returning device gets its latency back. A player
 * is a microphone: there is no other list of players.
 */
export interface MicSettings {
  /** "Active": this mic is a player. Phones are unless switched off, inputs once switched on. */
  player: boolean;
  /**
   * "Always sings": this player sings every song, in this place (0–8), without being asked;
   * null: joins songs. Only players have one, and never the same.
   */
  place: number | null;
  /** The player's name (local inputs; a phone's player has the name entered on the phone). */
  name: string;
  /**
   * The player's own gecko; null: the one their name gets. A phone's is chosen on the phone;
   * this remembers it for while the phone is away.
   */
  gecko: GeckoAvatar | null;
  difficulty: Difficulty;
  /** The limit used instead while "Precise difficulty" is on; null: the one the level comes to. */
  cents: number | null;
  /** Last seen name, for display while the mic is absent. */
  label: string;
  /** Latency offset (ms) subtracted from this mic's frame times before scoring. */
  offsetMs: number;
  calibration: CalibrationRecord | null;
}

export interface Settings {
  version: 2;
  /**
   * Display latency compensation (ms). Visuals (notes, lyrics, video) are drawn for
   * `audio time + avOffsetMs`, so a TV that shows pictures late needs a positive value.
   */
  avOffsetMs: number;
  /** Song preview volume in song select (0–1). */
  previewVolume: number;
  /** Song select preview muted (Ctrl+M / toolbar); nothing is fetched while muted. */
  previewMuted: boolean;
  /**
   * Even out song volume: songs (and their previews and replays) play at about the same
   * loudness, from the server's measurement (playback/loudness.ts). Applies from the next song.
   */
  evenVolume: boolean;
  /** A small dot on each lane's playhead at the pitch sung right now (sing/pitch-dot.ts). */
  pitchDot: boolean;
  /** The dot is drawn at the exact pitch; off: it stays inside a note's tube while the note counts. */
  smoothPitchDot: boolean;
  /** Players' pitch is judged by a limit in cents (`MicSettings.cents`) instead of by Easy, Medium or Hard. */
  preciseDifficulty: boolean;
  mics: Record<string, MicSettings>;
  /** Per stereo input device (by its display name): which channels are mics (mic setup). */
  micChannels: Record<string, MicChannels>;
  /** Party song queue (guests add songs from their phones; see queue/). */
  queueEnabled: boolean;
  /** After the results screen, start the next queued song after a short countdown. */
  queueAutoAdvance: boolean;
  /** Seconds of that countdown. */
  queueCountdownS: number;
  /** Songs one guest may have waiting in the queue; 0: shared out between the phones that are here. */
  queueSlots: number;
  effects: EffectsLevel;
  uiSounds: SoundLevel;
  /** What happens when a newer release is out (the shell does it, see shell/src/updates.ts). */
  updates: UpdateMode;
}

export const defaults: Settings = {
  version: 2,
  avOffsetMs: 0,
  previewVolume: 0.7,
  previewMuted: false,
  evenVolume: true,
  pitchDot: true,
  smoothPitchDot: true,
  preciseDifficulty: false,
  mics: {},
  micChannels: {},
  queueEnabled: true,
  queueAutoAdvance: true,
  queueCountdownS: 25,
  queueSlots: 0,
  effects: "full",
  uiSounds: "subtle",
  updates: "auto",
};

/** Download and install by itself, only show a note, or do not even ask. */
export type UpdateMode = "auto" | "notify" | "off";
export const UPDATE_MODES: UpdateMode[] = ["auto", "notify", "off"];

export const AV_OFFSET_LIMIT_MS = 500;
export const MIC_OFFSET_LIMIT_MS = 1000;
export const NAME_MAX = 16;
export const QUEUE_SLOTS_LIMIT = 20;
export const QUEUE_COUNTDOWNS_S = [10, 25, 45];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const oneOf = <T extends string>(v: unknown, list: T[], d: T): T => (list.includes(v as T) ? (v as T) : d);
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** Phones are players as soon as they connect; inputs of this computer are chosen. */
export function isPhoneKey(key: string): boolean {
  return key.startsWith("phone:") || key.startsWith("phone-name:");
}

function defaultMic(key: string, label = key): MicSettings {
  return { player: isPhoneKey(key), place: null, name: "", gecko: null, difficulty: "medium", cents: null, label, offsetMs: 0, calibration: null };
}

function sanitizeMics(raw: unknown): Record<string, MicSettings> {
  const out: Record<string, MicSettings> = {};
  if (!raw || typeof raw !== "object") return out;
  const places = new Set<unknown>();
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const r = v as Record<string, unknown>;
    const c = r.calibration as Record<string, unknown> | null | undefined;
    const d = defaultMic(key);
    const player = typeof r.player === "boolean" ? r.player : d.player;
    const place = player && Number.isInteger(r.place) && (r.place as number) >= 0 && (r.place as number) < MAX_SINGERS && !places.has(r.place) ? (r.place as number) : null;
    if (place !== null) places.add(place);
    out[key] = {
      player,
      place,
      // Empty names are allowed while typing; screens show "Player" for them.
      name: typeof r.name === "string" ? r.name.slice(0, NAME_MAX) : d.name,
      gecko: parseAvatar(r.gecko),
      difficulty: oneOf(r.difficulty, DIFFICULTIES, d.difficulty),
      cents: typeof r.cents === "number" && Number.isFinite(r.cents) ? clamp(Math.round(r.cents / CENTS_STEP) * CENTS_STEP, CENTS_STEP, CENTS_MAX) : null,
      label: typeof r.label === "string" ? r.label : key,
      offsetMs: Math.round(clamp(num(r.offsetMs, 0), -MIC_OFFSET_LIMIT_MS, MIC_OFFSET_LIMIT_MS)),
      calibration:
        c && typeof c === "object"
          ? {
              offsetMs: num(c.offsetMs, 0),
              spreadMs: num(c.spreadMs, 0),
              heard: num(c.heard, 0),
              total: num(c.total, 0),
              at: num(c.at, 0),
            }
          : null,
    };
  }
  return out;
}

export function sanitize(raw: Record<string, unknown>): Settings {
  return {
    version: 2,
    avOffsetMs: Math.round(clamp(num(raw.avOffsetMs, defaults.avOffsetMs), -AV_OFFSET_LIMIT_MS, AV_OFFSET_LIMIT_MS)),
    previewVolume: clamp(num(raw.previewVolume, defaults.previewVolume), 0, 1),
    previewMuted: raw.previewMuted === true,
    evenVolume: typeof raw.evenVolume === "boolean" ? raw.evenVolume : defaults.evenVolume,
    pitchDot: typeof raw.pitchDot === "boolean" ? raw.pitchDot : defaults.pitchDot,
    smoothPitchDot: typeof raw.smoothPitchDot === "boolean" ? raw.smoothPitchDot : defaults.smoothPitchDot,
    preciseDifficulty: raw.preciseDifficulty === true,
    mics: sanitizeMics(raw.mics),
    micChannels: Object.fromEntries(
      Object.entries(raw.micChannels && typeof raw.micChannels === "object" ? (raw.micChannels as Record<string, unknown>) : {}).filter(
        ([, v]) => CHANNELS.includes(v as MicChannels),
      ),
    ) as Record<string, MicChannels>,
    queueEnabled: typeof raw.queueEnabled === "boolean" ? raw.queueEnabled : defaults.queueEnabled,
    queueAutoAdvance: typeof raw.queueAutoAdvance === "boolean" ? raw.queueAutoAdvance : defaults.queueAutoAdvance,
    queueCountdownS: QUEUE_COUNTDOWNS_S.includes(raw.queueCountdownS as number) ? (raw.queueCountdownS as number) : defaults.queueCountdownS,
    queueSlots: Math.round(clamp(num(raw.queueSlots, defaults.queueSlots), 0, QUEUE_SLOTS_LIMIT)),
    effects: oneOf(raw.effects, EFFECTS, defaults.effects),
    uiSounds: oneOf(raw.uiSounds, SOUNDS, defaults.uiSounds),
    updates: oneOf(raw.updates, UPDATE_MODES, defaults.updates),
  };
}

/** Keys of earlier versions that no longer mean anything; dropped from the file on the next save. */
export const RETIRED_KEYS = ["atmosphere", "showSyncHud", "players", "slots", "micsConfigured", "queueMaxPerGuest", "rankSublines", "checkForUpdates"];

/**
 * Version 1 had four player slots, each with a mic, next to the list of mics: the slots in
 * the game become players of their mics, with their name and difficulty (the first slot wins
 * where several shared one mic).
 */
function slotsToMics(raw: Record<string, unknown>): Record<string, unknown> {
  const mics = { ...(raw.mics && typeof raw.mics === "object" ? (raw.mics as Record<string, unknown>) : {}) };
  const seen = new Set<string>();
  for (const slot of (raw.slots as unknown[]).slice(0, clamp(Math.round(num(raw.players, 1)), 1, 4))) {
    const { name, mic, difficulty } = (slot ?? {}) as Record<string, unknown>;
    if (typeof mic !== "string" || !mic || seen.has(mic)) continue;
    seen.add(mic);
    const known = mics[mic];
    mics[mic] = { ...(known && typeof known === "object" ? known : {}), player: true, name, difficulty };
  }
  return mics;
}

/** The stored document as loaded: older versions brought up to date, retired keys dropped, everything else kept as it is. */
export function migrate(raw: Record<string, unknown>): Record<string, unknown> {
  const out = { ...raw };
  if (Array.isArray(raw.slots)) out.mics = slotsToMics(raw);
  // It was 3 unless somebody changed it (the file has every setting, also the untouched ones).
  const perGuest = raw.queueMaxPerGuest;
  if (raw.queueSlots === undefined && typeof perGuest === "number" && perGuest !== 3) out.queueSlots = perGuest;
  // Whoever switched the check off wants no automatic updates either.
  if (raw.updates === undefined && raw.checkForUpdates === false) out.updates = "off";
  for (const k of RETIRED_KEYS) delete out[k];
  return out;
}

type Listener = (s: Settings) => void;

/** Something the player should know about: the settings could not be loaded or saved. */
export interface SettingsProblem {
  kind: "load" | "save";
  message: string;
  /** Loads again (kind "load") or saves again (kind "save"). */
  retry(): void;
}

class SettingsStore {
  private raw: Record<string, unknown> = {};
  private current: Settings = { ...defaults };
  private listeners = new Set<Listener>();
  private problemListeners = new Set<(p: SettingsProblem | null) => void>();
  private saveTimer = 0;
  /** Set by a successful load; until then nothing is saved. */
  private loaded = false;
  /** Changes not yet sent (a save is due). */
  private dirty = false;
  /** The save loop in flight (one PUT at a time). */
  private saving: Promise<void> | null = null;
  loadError: string | null = null;
  problem: SettingsProblem | null = null;

  get value(): Readonly<Settings> {
    return this.current;
  }

  /**
   * Loads the settings. On failure the game runs on defaults, saving stays blocked, and a
   * "load" problem with a retry is reported. A later successful load replaces whatever was
   * changed meanwhile (the stored file wins over the defaults).
   */
  async load(): Promise<void> {
    try {
      this.raw = migrate(await api.getSettings());
      this.loadError = null;
      this.loaded = true;
      this.dirty = false;
      this.current = sanitize(this.raw);
      this.setProblem(null);
    } catch (e) {
      this.loadError = e instanceof Error ? e.message : String(e);
      console.error("loading settings failed", e);
      this.setProblem({
        kind: "load",
        message: `Settings could not be loaded (${this.loadError}). Changes will not be saved.`,
        retry: () => void this.load(),
      });
    }
    this.emit();
  }

  update(patch: Partial<Settings>): void {
    this.current = sanitize({ ...this.current, ...patch });
    this.raw = { ...this.raw, ...this.current };
    this.dirty = true;
    this.emit();
    // Debounced so holding an arrow key on a slider does not write the file 30 times a second.
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.flush(), 400);
  }

  /** Settings of a mic (defaults when it was never seen). */
  mic(key: string, label = key): MicSettings {
    return this.current.mics[key] ?? defaultMic(key, label);
  }

  /** How a mic's player is judged now: their level, or their limit in cents while "Precise difficulty" is on. */
  strictness(key: string): Strictness {
    const { difficulty, cents } = this.mic(key);
    return { difficulty, cents: this.current.preciseDifficulty ? (cents ?? LEVEL_CENTS[difficulty]) : null };
  }

  /**
   * Switches a mic on (a player) or off. A local player without a name, or with one another
   * player has by now, gets the first free "Player N"; one switched off gives its place back.
   */
  setPlayer(key: string, label: string, player: boolean): void {
    const m = this.mic(key, label);
    let { name, gecko } = m;
    if (player && !isPhoneKey(key)) {
      const others = Object.entries(this.current.mics).flatMap(([k, o]) => (o.player && k !== key ? [o] : []));
      const same = others.find((o) => o.name.trim() === name.trim());
      if (!name.trim() || same) {
        const taken = new Set(others.map((o) => o.name));
        let n = 1;
        while (taken.has(`Player ${n}`)) n++;
        name = `Player ${n}`;
        // A copy of the other player's: theirs, not this one's.
        if (same && JSON.stringify(same.gecko) === JSON.stringify(gecko)) gecko = null;
      }
    }
    this.update({
      mics: { ...this.current.mics, [key]: { ...m, label, player, name, gecko, place: player ? m.place : null } },
    });
  }

  /** Lets a player sing every song, in the first place nobody else has; false: all are taken. */
  setAlways(key: string, label: string, always: boolean): boolean {
    let place: number | null = null;
    if (always) {
      const taken = new Set(Object.entries(this.current.mics).flatMap(([k, m]) => (k === key ? [] : [m.place])));
      place = this.mic(key).place ?? Array.from({ length: MAX_SINGERS }, (_, i) => i).find((i) => !taken.has(i)) ?? null;
      if (place === null) return false;
    }
    this.updateMic(key, label, { place });
    return true;
  }

  updateMic(key: string, label: string, patch: Partial<MicSettings>): void {
    this.update({ mics: { ...this.current.mics, [key]: { ...this.mic(key, label), label, ...patch } } });
  }

  /**
   * Saves pending changes now. Resolves when everything changed so far is stored (or a
   * save failed: then a "save" problem is reported and the changes stay pending). Never
   * saves before a successful load.
   */
  flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    if (!this.loaded) return Promise.resolve();
    // Joins the running loop: it picks up the latest state after its current PUT.
    this.saving ??= this.saveLoop().finally(() => (this.saving = null));
    return this.saving;
  }

  private async saveLoop(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      const doc = this.raw;
      try {
        await api.putSettings(doc);
        if (this.problem?.kind === "save") this.setProblem(null);
      } catch (e) {
        this.dirty = true;
        const msg = e instanceof Error ? e.message : String(e);
        console.error("saving settings failed", e);
        this.setProblem({ kind: "save", message: `Settings could not be saved (${msg}).`, retry: () => void this.flush() });
        return;
      }
    }
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Called with the current problem (null: none) whenever it changes. */
  onProblem(fn: (p: SettingsProblem | null) => void): () => void {
    this.problemListeners.add(fn);
    return () => this.problemListeners.delete(fn);
  }

  private setProblem(p: SettingsProblem | null): void {
    if (!p && !this.problem) return;
    this.problem = p;
    for (const fn of this.problemListeners) fn(p);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.current);
  }
}

export const settings = new SettingsStore();
