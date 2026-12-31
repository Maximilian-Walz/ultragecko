/**
 * All microphones of the game, local and phones, behind one interface: a list for the
 * setup screen, per-mic frame subscriptions for scoring and calibration, and live
 * level/pitch for meters. Local devices that are players, once opened, stay open for the
 * whole session, so their capture pipeline (and with it the latency that calibration
 * measured) does not change between the setup screen and singing. The mic setup opens
 * every input to show its level; leaving it closes the ones no player uses.
 */
import { audioContext } from "../playback/clock";
import { isPhoneKey, settings } from "../settings";
import { LocalMics, localKey } from "./local";
import { PhoneHub } from "./phones";
import { SILENCE_LEVEL, type FrameListener, type MicFrame, type MicInfo, type MicLive, type Player } from "./types";

/** Frames kept per mic for diagnostics and tests (about 20 s at 100 frames/s). */
const RECENT_FRAMES = 2000;

export class MicManager {
  readonly ctx = audioContext();
  readonly local: LocalMics;
  readonly phones: PhoneHub;
  private listeners = new Map<string, Set<FrameListener>>();
  private allListeners = new Set<(key: string, frames: MicFrame[]) => void>();
  private changeListeners = new Set<() => void>();
  private liveState = new Map<string, MicLive>();
  private recentFrames = new Map<string, MicFrame[]>();
  private changeQueued = false;
  /** info() lookups, valid while nothing changed (see info()). */
  private infoCache = new Map<string, MicInfo>();
  private infoCacheFor: { rev: number; settings: unknown } = { rev: -1, settings: null };
  /** Bumped (synchronously) on every change of the mics' state that list() shows. */
  private rev = 0;
  /** The mic setup shows every input (openAll) until closeUnassigned. */
  private showingAll = false;

  constructor() {
    const emit = (key: string, frames: MicFrame[]) => this.dispatch(key, frames);
    const changed = () => {
      this.rev++;
      this.changed();
    };
    this.local = new LocalMics(this.ctx, emit, changed);
    this.phones = new PhoneHub(this.ctx, emit, changed, () => new Set(settings.value.fixedSingers));
    // A refresh closes devices that went away or whose capture ended; a player's device that
    // is (back) in the list is opened again at once, not only at the next song or mic setup.
    this.local.onDevicesChanged = () => {
      void this.openAssigned()
        .then(() => (this.showingAll ? this.local.ensureOpen("all") : undefined))
        .catch((e: unknown) => console.error("microphones", e));
    };
    this.phones.onDetail = () => this.rev++;
    this.phones.onForget = (keys) => {
      for (const k of keys) {
        this.liveState.delete(k);
        this.recentFrames.delete(k);
      }
    };
  }

  /** Connects to phones, lists local devices and opens the ones players use. */
  async start(): Promise<void> {
    this.phones.start();
    await this.local.refresh();
    await this.pickDefaultMic();
    await this.openAssigned();
  }

  /** Keys of the local mics that are players, connected or not. */
  private assignedKeys(): string[] {
    return Object.entries(settings.value.mics).flatMap(([key, m]) => (m.player && !isPhoneKey(key) ? [key] : []));
  }

  /** The players, in list order: this computer's mics, then phones as they joined. */
  players(): Player[] {
    return this.list().flatMap((m) => {
      const s = settings.mic(m.key, m.label);
      if (!s.player) return [];
      const name = m.kind === "phone" ? m.label : s.name.trim() || "Player";
      return [{ key: m.key, kind: m.kind, name, difficulty: s.difficulty, connected: m.connected }];
    });
  }

  /** The players who sing every song, in lane order; empty: the game asks before each song. */
  fixedSingers(): Player[] {
    const s = settings.value;
    if (s.singerMode !== "fixed" || !s.fixedSingers.length) return [];
    const players = this.players();
    return s.fixedSingers.flatMap((key) => players.find((p) => p.key === key) ?? []);
  }

  /** Opens the local devices that are players, so whoever joins a song is heard at once. */
  async openAssigned(): Promise<void> {
    await this.local.ensureOpen(this.assignedKeys());
  }

  /** Leaving the mic setup: closes the local inputs no player uses, opens the assigned ones. */
  async closeUnassigned(): Promise<void> {
    this.showingAll = false;
    // Opens in flight settle first, so a device the mic setup was still opening does not
    // stay open behind it.
    await this.local.settled();
    // The mic setup was entered again meanwhile (left and re-entered while its inputs were
    // still opening): it shows every input, so nothing is closed; leaving it again does that.
    if (this.showingAll) return;
    this.local.closeExcept(this.assignedKeys());
    await this.openAssigned();
  }

  /** Opens every local input (mic setup screen: show all levels); monitors only if asked. */
  async openAll(monitors = false): Promise<void> {
    this.showingAll = true;
    await this.local.refresh();
    // The mic setup was left while the device list was read: open nothing more.
    if (!this.showingAll) return;
    await this.local.ensureOpen(monitors ? "all+monitors" : "all");
  }

  /**
   * First start: nothing configured yet, so the system's default input (left channel if it
   * is stereo) is the first player, which makes "plug in a mic and play" work.
   */
  private async pickDefaultMic(): Promise<void> {
    if (settings.value.micsConfigured || this.assignedKeys().length) return;
    const first = this.local.infos().find((m) => !m.monitor);
    if (!first) return;
    // Open it first: only then is it known whether it is mono or split into L/R.
    await this.local.ensureOpen([first.key]);
    const opened = this.local.infos().find((m) => m.connected) ?? first;
    settings.setPlayer(opened.key, opened.label, true);
  }

  list(): MicInfo[] {
    const out = [...this.local.infos(), ...this.phones.infos()];
    // A stereo device not opened yet is listed as its mono key; once open, as L/R.
    const keys = new Set(out.map((m) => m.key));
    // Players of this computer and fixed singers that are absent now still show up (as offline).
    for (const key of [...this.assignedKeys(), ...settings.value.fixedSingers]) {
      if (keys.has(key)) continue;
      keys.add(key);
      out.push({
        key,
        kind: isPhoneKey(key) ? "phone" : "local",
        label: settings.mic(key).label || key,
        connected: false,
        detail: "not connected",
      });
    }
    return out;
  }

  /**
   * The entry of list() for this key. The sing screen asks for every player's mic on every
   * frame, so the answer comes from a map built from list() once per change: every change
   * of the local and phone mics bumps `rev`, and the offline entries depend only on the
   * settings, whose value object is replaced on every change.
   */
  info(key: string): MicInfo | undefined {
    const at = this.infoCacheFor;
    if (at.rev !== this.rev || at.settings !== settings.value) {
      this.infoCache.clear();
      // The first entry of a key wins, as with list().find().
      for (const m of this.list()) if (!this.infoCache.has(m.key)) this.infoCache.set(m.key, m);
      at.rev = this.rev;
      at.settings = settings.value;
    }
    return this.infoCache.get(key);
  }

  subscribe(key: string, fn: FrameListener): () => void {
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  /** Frames of every mic (calibration). */
  subscribeAll(fn: (key: string, frames: MicFrame[]) => void): () => void {
    this.allListeners.add(fn);
    return () => this.allListeners.delete(fn);
  }

  onChange(fn: () => void): () => void {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  live(key: string): MicLive | undefined {
    return this.liveState.get(key);
  }

  /** Recent frames of a mic, oldest first (diagnostics and automated tests). */
  recent(key: string): MicFrame[] {
    return this.recentFrames.get(key) ?? [];
  }

  private dispatch(key: string, frames: MicFrame[]): void {
    if (frames.length === 0) return;
    const now = performance.now();
    let live = this.liveState.get(key);
    if (!live) this.liveState.set(key, (live = { level: 0, midi: null, lastFrameAt: 0, lastSoundAt: 0 }));
    for (const f of frames) {
      live.level = Math.max(f.level, live.level * 0.9);
      if (f.midi !== null) live.midi = f.midi;
      if (f.level >= SILENCE_LEVEL) live.lastSoundAt = now;
    }
    if (frames[frames.length - 1].midi === null && now - live.lastSoundAt > 300) live.midi = null;
    live.lastFrameAt = now;
    let rec = this.recentFrames.get(key);
    if (!rec) this.recentFrames.set(key, (rec = []));
    rec.push(...frames);
    if (rec.length > RECENT_FRAMES * 1.25) rec.splice(0, rec.length - RECENT_FRAMES);
    for (const fn of this.listeners.get(key) ?? []) fn(frames);
    for (const fn of this.allListeners) fn(key, frames);
  }

  private changed(): void {
    // Coalesce bursts (device list + several opens) into one notification.
    if (this.changeQueued) return;
    this.changeQueued = true;
    queueMicrotask(() => {
      this.changeQueued = false;
      for (const fn of this.changeListeners) fn();
    });
  }
}

let instance: MicManager | null = null;

/** The app-wide mic manager (created on first use). */
export function mics(): MicManager {
  instance ??= new MicManager();
  return instance;
}

export { localKey };
