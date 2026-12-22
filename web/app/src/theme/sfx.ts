/**
 * Interface sounds, synthesised with Web Audio (no audio files): soft electric ticks,
 * glass-tube pings and neon buzz, and a muted low double tap for "can't do that". Quiet and short, well under the preview music.
 *
 * Never while singing or calibrating: live microphones would pick them up as pitch. The
 * calibration blocks them (`block()`); the sing screen gates them (`gate()`: blocked while
 * the song plays, open in its menus while paused); blocked means no new sound starts at
 * all. Level: setting "Interface sounds" (off / subtle / normal), independent of the
 * preview mute.
 */
import { audioContext } from "../playback/clock";
import { settings } from "../settings";

export type SoundName = "move" | "confirm" | "back" | "random" | "connect" | "spark" | "deny";

/** Master gain per level; every sound peaks at about this (subtle ≈ −30 dBFS). */
const LEVEL = { off: 0, subtle: 0.032, normal: 0.07 } as const;
/** Holding a key: at most one (softer) tick per this many ms, a light purr. */
const REPEAT_GAP_MS = 75;
/**
 * "Can't do that" ("deny"): presses closer together than this sound once, and a held key
 * refuses once: its repeats stay silent while they keep coming less than
 * `DENY_HOLD_GAP_MS` apart (a key held into a limit still refuses once).
 */
const DENY_MIN_GAP_MS = 180;
const DENY_HOLD_GAP_MS = 600;

/** Timing of the results race (seconds from the start), for `startCountUp`. */
export interface CountUpRace {
  /** When the leading score passes each title threshold: one rising step each. */
  steps: number[];
  /** When the other players' scores stop counting. */
  stops: number[];
}

class Sfx {
  private ctx: AudioContext | null = null;
  private bus: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private blockers = new Set<string>();
  /** Blocks that depend on state: a reason blocks while its function returns true. */
  private gates = new Map<string, () => boolean>();
  private lastMove = 0;
  private lastDenyAsk = -Infinity;
  /** The last sounds that started (newest last) and how many started in all (tests read them). */
  readonly played: SoundName[] = [];
  playedCount = 0;

  /** Blocks (or unblocks) every sound for a reason ("sing", "calibration"). */
  block(reason: string, on: boolean): void {
    if (on) this.blockers.add(reason);
    else this.blockers.delete(reason);
    if (on) this.hum?.stop(true);
  }

  /**
   * Blocks sounds for `reason` whenever `blocked()` returns true (checked as each sound
   * starts); `null` removes it.
   */
  gate(reason: string, blocked: (() => boolean) | null): void {
    if (blocked) this.gates.set(reason, blocked);
    else this.gates.delete(reason);
  }

  get blocked(): boolean {
    if (this.blockers.size > 0) return true;
    for (const g of this.gates.values()) if (g()) return true;
    return false;
  }

  /**
   * Plays a sound although `reason` blocks sounds (any other blocker still applies; the
   * Interface sounds level still applies). For the sing screen's title sign, which buzzes
   * on before the first note, so no note can score it.
   */
  playDespite(reason: string, name: SoundName): void {
    const had = this.blockers.delete(reason);
    const gate = this.gates.get(reason);
    this.gates.delete(reason);
    try {
      this.play(name);
    } finally {
      if (had) this.blockers.add(reason);
      if (gate) this.gates.set(reason, gate);
    }
  }

  private gain(): number {
    return LEVEL[settings.value.uiSounds] ?? 0;
  }

  /** The output bus, or null when sounds must not play now. */
  private out(): { ctx: AudioContext; bus: GainNode } | null {
    const g = this.gain();
    if (g <= 0 || this.blocked) return null;
    const ctx = (this.ctx ??= audioContext());
    if (ctx.state !== "running") return null;
    if (!this.bus) {
      this.bus = ctx.createGain();
      this.bus.connect(ctx.destination);
    }
    this.bus.gain.value = g;
    return { ctx, bus: this.bus };
  }

  private noiseBuffer(ctx: AudioContext): AudioBuffer {
    if (!this.noise) {
      const b = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      this.noise = b;
    }
    return this.noise;
  }

  /** One decaying partial. */
  private tone(ctx: AudioContext, dest: AudioNode, at: number, type: OscillatorType, freq: number, amp: number, decay: number, attack = 0.002): void {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, at);
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(amp, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
    o.connect(g).connect(dest);
    o.start(at);
    o.stop(at + attack + decay + 0.02);
  }

  private click(ctx: AudioContext, dest: AudioNode, at: number, amp: number, hp: number, dur = 0.006): void {
    const s = ctx.createBufferSource();
    s.buffer = this.noiseBuffer(ctx);
    const f = ctx.createBiquadFilter();
    f.type = "highpass";
    f.frequency.value = hp;
    const g = ctx.createGain();
    g.gain.setValueAtTime(amp, at);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    s.connect(f).connect(g).connect(dest);
    s.start(at, Math.random() * 0.5);
    s.stop(at + dur + 0.01);
  }

  /** `repeat`: the call comes from a held key (thinned out to a soft purr). */
  play(name: SoundName, repeat = false): void {
    const o = this.out();
    if (!o) return;
    const { ctx, bus } = o;
    if (name === "deny") {
      const now = performance.now();
      const since = now - this.lastDenyAsk;
      this.lastDenyAsk = now;
      if (since < (repeat ? DENY_HOLD_GAP_MS : DENY_MIN_GAP_MS)) return;
    }
    this.played.push(name);
    this.playedCount++;
    if (this.played.length > 40) this.played.shift();
    const t = ctx.currentTime + 0.005;
    const jitter = () => 1 + (Math.random() - 0.5) * 0.12;
    switch (name) {
      case "move": {
        const now = performance.now();
        if (repeat && now - this.lastMove < REPEAT_GAP_MS) return;
        this.lastMove = now;
        if (repeat) {
          this.tone(ctx, bus, t, "triangle", 950 * jitter(), 0.35, 0.018);
        } else {
          this.tone(ctx, bus, t, "triangle", 2300 * jitter(), 0.55, 0.028);
          this.click(ctx, bus, t, 0.35, 3500);
        }
        return;
      }
      case "confirm":
        // Glass tube ping: a fundamental and the glassy inharmonic partial (×2.76).
        this.tone(ctx, bus, t, "sine", 1568, 0.8, 0.32, 0.003);
        this.tone(ctx, bus, t, "sine", 1568 * 2.76, 0.22, 0.16, 0.002);
        this.click(ctx, bus, t, 0.25, 5000, 0.004);
        return;
      case "back":
        this.tone(ctx, bus, t, "sine", 988, 0.55, 0.2, 0.004);
        this.tone(ctx, bus, t, "sine", 988 * 2.76, 0.1, 0.09, 0.003);
        return;
      case "random": {
        // A flicker run: quick ticks rising in pitch over a faint mains buzz.
        for (let i = 0; i < 7; i++) {
          const at = t + i * 0.042 + Math.random() * 0.01;
          this.tone(ctx, bus, at, "triangle", (1300 + i * 210) * jitter(), 0.45, 0.02);
        }
        this.buzz(ctx, bus, t, 0.32, 0.12);
        return;
      }
      case "connect": {
        // A neon sign buzzing on: a flickering mains buzz, then a soft ping.
        this.buzz(ctx, bus, t, 0.5, 0.3, [0, 0.06, 0.09, 0.17, 0.2]);
        this.tone(ctx, bus, t + 0.32, "sine", 2093, 0.35, 0.25, 0.004);
        return;
      }
      case "deny":
        // "Can't do that": two muted, low taps a minor third apart, the second lower and
        // softer (a gentle "uh-uh"). Warm sines bending down a little, through a low-pass:
        // a dull tap on glass, never a buzz.
        this.tap(ctx, bus, t, 311.13, 0.7, 0.075);
        this.tap(ctx, bus, t + 0.1, 261.63, 0.55, 0.11);
        return;
      case "spark":
        for (let i = 0; i < 4; i++) this.click(ctx, bus, t + i * 0.035 + Math.random() * 0.02, 0.5, 4500, 0.018);
        this.tone(ctx, bus, t + 0.05, "sine", 2637, 0.55, 0.4, 0.003);
        this.tone(ctx, bus, t + 0.05, "sine", 2637 * 2.76, 0.12, 0.2, 0.002);
        return;
    }
  }

  /** A dull, muted tap: a sine (and a faint octave) bending down to `freq`, low-passed. */
  private tap(ctx: AudioContext, dest: AudioNode, at: number, freq: number, amp: number, decay: number): void {
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 900;
    lp.Q.value = 0.5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(amp, at + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 0.005 + decay);
    lp.connect(g).connect(dest);
    for (const [mul, level] of [
      [1, 1],
      [2, 0.18],
    ]) {
      const o = ctx.createOscillator();
      const og = ctx.createGain();
      o.type = "sine";
      o.frequency.setValueAtTime(freq * mul * 1.07, at);
      o.frequency.exponentialRampToValueAtTime(freq * mul, at + 0.03);
      og.gain.value = level;
      o.connect(og).connect(lp);
      o.start(at);
      o.stop(at + decay + 0.03);
    }
  }

  /** Mains buzz through a band-pass; `flicker`: on/off toggle times (s) for a sign starting up. */
  private buzz(ctx: AudioContext, dest: AudioNode, at: number, dur: number, amp: number, flicker: number[] = []): void {
    const o = ctx.createOscillator();
    o.type = "sawtooth";
    o.frequency.value = 100;
    const f = ctx.createBiquadFilter();
    f.type = "bandpass";
    f.frequency.value = 1400;
    f.Q.value = 1.5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, at);
    let on = false;
    for (const k of flicker) {
      on = !on;
      g.gain.setValueAtTime(on ? amp : amp * 0.1, at + k);
    }
    if (!flicker.length) g.gain.linearRampToValueAtTime(amp, at + 0.02);
    g.gain.setValueAtTime(amp, at + dur * 0.7);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(f).connect(g).connect(dest);
    o.start(at);
    o.stop(at + dur + 0.02);
  }

  private hum: { stop(fast?: boolean): void } | null = null;

  /** Rising hum while the results count up (`seconds` long); returns a stop function. */
  startHum(seconds: number): () => void {
    this.hum?.stop(true);
    const o = this.out();
    if (!o) return () => {};
    const { ctx, bus } = o;
    const t = ctx.currentTime + 0.01;
    const osc = ctx.createOscillator();
    const sub = ctx.createOscillator();
    const lp = ctx.createBiquadFilter();
    const g = ctx.createGain();
    osc.type = "sawtooth";
    sub.type = "sine";
    osc.frequency.setValueAtTime(98, t);
    osc.frequency.exponentialRampToValueAtTime(147, t + seconds);
    sub.frequency.setValueAtTime(49, t);
    sub.frequency.exponentialRampToValueAtTime(73.5, t + seconds);
    lp.type = "lowpass";
    lp.Q.value = 3;
    lp.frequency.setValueAtTime(260, t);
    lp.frequency.exponentialRampToValueAtTime(1500, t + seconds);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.28, t + 0.25);
    g.gain.linearRampToValueAtTime(0.5, t + seconds);
    osc.connect(lp);
    sub.connect(lp);
    lp.connect(g).connect(bus);
    osc.start(t);
    sub.start(t);
    let stopped = false;
    const stop = (fast = false) => {
      if (stopped) return;
      stopped = true;
      const n = ctx.currentTime;
      g.gain.cancelScheduledValues(n);
      g.gain.setValueAtTime(g.gain.value, n);
      g.gain.exponentialRampToValueAtTime(0.0001, n + (fast ? 0.05 : 0.25));
      osc.stop(n + 0.3);
      sub.stop(n + 0.3);
      if (this.hum === handle) this.hum = null;
    };
    const handle = { stop };
    this.hum = handle;
    return stop;
  }

  /**
   * Results count-up (`seconds` long): glass ticks climbing a C major pentatonic ladder
   * over a quiet rising hum, slowing slightly towards the end. How high it climbs depends
   * on `rank` (1..8, the best end title on screen): a low result stops a few rungs up, the
   * top rank runs the whole ladder. Ends without a closing note: `resolve(rank)` plays it at
   * the reveal. Returns a stop function (fades whatever is still sounding or scheduled).
   */
  startCountUp(seconds: number, rank: number, race?: CountUpRace): () => void {
    this.hum?.stop(true);
    const o = this.out();
    if (!o) return () => {};
    const { ctx, bus } = o;
    // Everything of the figure goes through its own gain, so stopping early silences
    // ticks that are still scheduled.
    const fig = ctx.createGain();
    fig.connect(bus);
    const t = ctx.currentTime + 0.01;
    const r = Math.max(1, Math.min(8, Math.round(rank)));
    // The race: a step whenever the leading tube passes a title mark; otherwise even steps
    // with a slight ritardando, the last one just before the reveal.
    const times = race
      ? [0, ...race.steps.filter((s) => s > 0 && s < seconds)].slice(0, LADDER.length)
      : Array.from({ length: 3 + r }, (_, i) => seconds * 0.9 * (1 - (1 - i / (3 + r)) ** 1.3));
    const steps = times.length;
    // The other players' tubes stopping: a soft, low glass knock each.
    for (const s of race?.stops ?? []) {
      if (s <= 0 || s >= seconds) continue;
      this.tone(ctx, fig, t + s, "sine", 261.63, 0.18, 0.09, 0.002);
      this.click(ctx, fig, t + s, 0.06, 1800, 0.006);
    }
    for (let i = 0; i < steps; i++) {
      const at = t + times[i];
      const f = LADDER[i];
      const amp = 0.26 + 0.2 * (i / Math.max(1, steps - 1));
      this.tone(ctx, fig, at, "sine", f, amp, 0.11, 0.002);
      this.tone(ctx, fig, at, "sine", f * 2.76, amp * 0.18, 0.05, 0.001);
      this.click(ctx, fig, at, 0.12, 4500, 0.004);
    }
    // A quieter version of the old hum underneath: the tube charging.
    const osc = ctx.createOscillator();
    const lp = ctx.createBiquadFilter();
    const g = ctx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(130.81, t);
    osc.frequency.exponentialRampToValueAtTime(196, t + seconds);
    lp.type = "lowpass";
    lp.Q.value = 2;
    lp.frequency.setValueAtTime(240, t);
    lp.frequency.exponentialRampToValueAtTime(900, t + seconds);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.12, t + 0.2);
    g.gain.linearRampToValueAtTime(0.2, t + seconds);
    g.gain.linearRampToValueAtTime(0.0001, t + seconds + 0.12);
    osc.connect(lp).connect(g).connect(fig);
    osc.start(t);
    osc.stop(t + seconds + 0.2);
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      const n = ctx.currentTime;
      fig.gain.cancelScheduledValues(n);
      fig.gain.setValueAtTime(fig.gain.value, n);
      fig.gain.exponentialRampToValueAtTime(0.0001, n + 0.06);
      osc.stop(n + 0.1);
      window.setTimeout(() => fig.disconnect(), 200);
      if (this.hum === handle) this.hum = null;
    };
    const handle = { stop };
    this.hum = handle;
    window.setTimeout(() => {
      if (this.hum === handle) this.hum = null;
    }, (seconds + 0.3) * 1000);
    return stop;
  }

  /**
   * The results reveal: a glass chord by rank, the figure's resolution. Low ranks close on
   * a quiet open fifth, the middle on a triad, the top on a full spread chord with sparks.
   * Rank 0 (Hibernating): a tube switching off. The same loudness at every rank: more
   * notes, each softer.
   */
  resolve(rank: number): void {
    const o = this.out();
    if (!o) return;
    const { ctx, bus } = o;
    const t = ctx.currentTime + 0.01;
    if (rank <= 0) {
      // Power down: a sagging tone and a last flicker of buzz.
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(392, t);
      osc.frequency.exponentialRampToValueAtTime(131, t + 0.45);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.4, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      osc.connect(g).connect(bus);
      osc.start(t);
      osc.stop(t + 0.55);
      this.buzz(ctx, bus, t, 0.22, 0.1, [0, 0.05, 0.08, 0.15]);
      return;
    }
    const r = Math.min(8, Math.round(rank));
    const chord = CHORDS[r - 1];
    const each = 0.62 / Math.sqrt(chord.length);
    const decay = 0.35 + r * 0.07;
    chord.forEach((f, i) => {
      // Spread upwards like fingers on glass; the top rank rolls a little wider.
      const at = t + i * (r >= 7 ? 0.028 : 0.016);
      this.tone(ctx, bus, at, "sine", f, each * (i === 0 ? 1.1 : 1), decay, 0.003);
      this.tone(ctx, bus, at, "sine", f * 2.76, each * 0.12, decay * 0.4, 0.002);
    });
    this.click(ctx, bus, t, 0.2, 5000, 0.004);
    // Good ranks: the sign strikes on with the neon flicker of "connect" (quieter).
    if (r >= 5) this.buzz(ctx, bus, t, 0.3 + (r - 5) * 0.04, 0.06 + (r - 5) * 0.015, [0, 0.05, 0.08, 0.14, 0.17]);
    if (r >= 7) {
      for (let i = 0; i < (r === 8 ? 5 : 3); i++) this.click(ctx, bus, t + 0.06 + i * 0.04 + Math.random() * 0.02, 0.35, 4500, 0.016);
    }
  }
}

/** C major pentatonic from C5 upwards: the count-up's rungs. */
const LADDER = [523.25, 587.33, 659.26, 783.99, 880, 1046.5, 1174.66, 1318.51, 1567.98, 1760, 2093];

/** Closing chords by end title rank 1..8 (Hz), from a quiet open fifth to a full spread. */
const CHORDS: readonly number[][] = [
  [392, 523.25],
  [523.25, 783.99],
  [523.25, 659.26, 783.99],
  [523.25, 659.26, 783.99, 1046.5],
  [261.63, 523.25, 659.26, 783.99, 1046.5],
  [261.63, 523.25, 659.26, 783.99, 1046.5, 1318.51],
  [261.63, 523.25, 659.26, 783.99, 1046.5, 1318.51, 1567.98],
  [261.63, 523.25, 659.26, 783.99, 1046.5, 1318.51, 1567.98, 2093],
];

export const sfx = new Sfx();
