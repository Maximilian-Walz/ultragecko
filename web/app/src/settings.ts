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
import { api } from "./api";

export type Difficulty = "easy" | "medium" | "hard";
export const DIFFICULTIES: Difficulty[] = ["easy", "medium", "hard"];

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

/** One of the four player slots: who sings with which microphone. */
export interface PlayerSlot {
  name: string;
  /** Mic key (see mics/types.ts), or null: this player is not scored. */
  mic: string | null;
  difficulty: Difficulty;
}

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
 * channel, or a phone's device id), so a returning device gets its latency back.
 */
export interface MicSettings {
  /** Last seen name, for display while the mic is absent. */
  label: string;
  /** Latency offset (ms) subtracted from this mic's frame times before scoring. */
  offsetMs: number;
  calibration: CalibrationRecord | null;
}

export interface Settings {
  version: 1;
  /**
   * Display latency compensation (ms). Visuals (notes, lyrics, video) are drawn for
   * `audio time + avOffsetMs`, so a TV that shows pictures late needs a positive value.
   */
  avOffsetMs: number;
  /** Player lanes on the sing screen (1–4); set on the Microphones & players screen. */
  players: number;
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
  /** Always four slots; the first `players` are in the game. */
  slots: PlayerSlot[];
  mics: Record<string, MicSettings>;
  /** Per stereo input device (by its display name): which channels are mics (mic setup). */
  micChannels: Record<string, MicChannels>;
  /** Set once the mic setup was saved (or a default mic was picked automatically). */
  micsConfigured: boolean;
  /** Party song queue (guests add songs from their phones; see queue/). */
  queueEnabled: boolean;
  /** After the results screen, start the next queued song after a short countdown. */
  queueAutoAdvance: boolean;
  /** Songs one guest may have waiting in the queue. */
  queueMaxPerGuest: number;
  effects: EffectsLevel;
  uiSounds: SoundLevel;
  /** A small encouraging line under every end title on the results screen. */
  rankSublines: boolean;
  /**
   * Ask GitHub once a day whether a newer release is out (the shell does the request, see
   * shell/src/update-check.ts); song select then shows "Update available".
   */
  checkForUpdates: boolean;
}

export const defaults: Settings = {
  version: 1,
  avOffsetMs: 0,
  players: 1,
  previewVolume: 0.7,
  previewMuted: false,
  evenVolume: true,
  pitchDot: true,
  slots: [1, 2, 3, 4].map((n) => ({ name: `Player ${n}`, mic: null, difficulty: "medium" as Difficulty })),
  mics: {},
  micChannels: {},
  micsConfigured: false,
  queueEnabled: true,
  queueAutoAdvance: true,
  queueMaxPerGuest: 3,
  effects: "full",
  uiSounds: "subtle",
  rankSublines: true,
  checkForUpdates: true,
};

export const AV_OFFSET_LIMIT_MS = 500;
export const MIC_OFFSET_LIMIT_MS = 1000;
export const NAME_MAX = 16;
export const QUEUE_MAX_PER_GUEST_LIMIT = 20;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const oneOf = <T extends string>(v: unknown, list: T[], d: T): T => (list.includes(v as T) ? (v as T) : d);
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function sanitizeSlots(raw: unknown): PlayerSlot[] {
  const list = Array.isArray(raw) ? raw : [];
  return defaults.slots.map((d, i) => {
    const r = (list[i] ?? {}) as Record<string, unknown>;
    // Empty names are allowed while typing; screens show "Player N" for them.
    const name = typeof r.name === "string" ? r.name.slice(0, NAME_MAX) : d.name;
    return {
      name,
      mic: typeof r.mic === "string" && r.mic ? r.mic : null,
      difficulty: DIFFICULTIES.includes(r.difficulty as Difficulty) ? (r.difficulty as Difficulty) : d.difficulty,
    };
  });
}

function sanitizeMics(raw: unknown): Record<string, MicSettings> {
  const out: Record<string, MicSettings> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const r = v as Record<string, unknown>;
    const c = r.calibration as Record<string, unknown> | null | undefined;
    out[key] = {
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
    version: 1,
    avOffsetMs: Math.round(clamp(num(raw.avOffsetMs, defaults.avOffsetMs), -AV_OFFSET_LIMIT_MS, AV_OFFSET_LIMIT_MS)),
    players: Math.round(clamp(num(raw.players, defaults.players), 1, 4)),
    previewVolume: clamp(num(raw.previewVolume, defaults.previewVolume), 0, 1),
    previewMuted: raw.previewMuted === true,
    evenVolume: typeof raw.evenVolume === "boolean" ? raw.evenVolume : defaults.evenVolume,
    pitchDot: typeof raw.pitchDot === "boolean" ? raw.pitchDot : defaults.pitchDot,
    slots: sanitizeSlots(raw.slots),
    mics: sanitizeMics(raw.mics),
    micChannels: Object.fromEntries(
      Object.entries(raw.micChannels && typeof raw.micChannels === "object" ? (raw.micChannels as Record<string, unknown>) : {}).filter(
        ([, v]) => CHANNELS.includes(v as MicChannels),
      ),
    ) as Record<string, MicChannels>,
    micsConfigured: raw.micsConfigured === true,
    queueEnabled: typeof raw.queueEnabled === "boolean" ? raw.queueEnabled : defaults.queueEnabled,
    queueAutoAdvance: typeof raw.queueAutoAdvance === "boolean" ? raw.queueAutoAdvance : defaults.queueAutoAdvance,
    queueMaxPerGuest: Math.round(clamp(num(raw.queueMaxPerGuest, defaults.queueMaxPerGuest), 1, QUEUE_MAX_PER_GUEST_LIMIT)),
    effects: oneOf(raw.effects, EFFECTS, defaults.effects),
    uiSounds: oneOf(raw.uiSounds, SOUNDS, defaults.uiSounds),
    rankSublines: typeof raw.rankSublines === "boolean" ? raw.rankSublines : defaults.rankSublines,
    checkForUpdates: typeof raw.checkForUpdates === "boolean" ? raw.checkForUpdates : defaults.checkForUpdates,
  };
}

/** Keys of earlier versions that no longer mean anything; dropped from the file on the next save. */
export const RETIRED_KEYS = ["atmosphere", "showSyncHud"];

/** The stored document as loaded: retired keys dropped, everything else kept as it is. */
export function migrate(raw: Record<string, unknown>): Record<string, unknown> {
  const out = { ...raw };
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

  /** Updates one player slot. */
  updateSlot(i: number, patch: Partial<PlayerSlot>): void {
    const slots = this.current.slots.map((s, j) => (j === i ? { ...s, ...patch } : s));
    this.update({ slots, micsConfigured: true });
  }

  /** Settings of a mic (defaults when it was never seen). */
  mic(key: string, label = key): MicSettings {
    return this.current.mics[key] ?? { label, offsetMs: 0, calibration: null };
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
