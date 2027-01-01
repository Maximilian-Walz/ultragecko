/**
 * Microphones & players: a player is a microphone (local inputs and phones). Every mic is one
 * line of a table with the same columns: Active, Name, Gecko, Difficulty, Always sings (every
 * song, in a place of its own, instead of being asked), Latency, and Channel for stereo inputs.
 * An inactive mic has only its switch (and channel); a phone's name and gecko are chosen on
 * the phone. Above the list the automatic latency calibration; on the right the QR code for
 * phones and what there is to know about the focused mic and field.
 *
 * "Identify": a mic's line lights up while it hears a voice, so passing mics around is easy:
 * hum and see which line reacts.
 *
 * Inputs: a stereo device has a Channel value (Left / Right / Both: most stereo inputs carry
 * one mic twice, a karaoke receiver two mics on L/R) instead of a line per channel; with Both
 * it has two. Players' devices come first, then likely microphones, then the rest;
 * inputs that are not microphones ("Monitor of …" loopbacks, the "Default" alias) wait
 * behind a "Show all inputs" row unless one is a player.
 *
 * Keyboard: ↑/↓ go through the players and keep the column (also past lines that do not have
 * it), Tab / Shift+Tab go to the next / previous field, ←/→ change the focused value, Enter
 * and Space flip switches; typing edits a focused name, Esc goes back. Only the button
 * above the list starts the calibration. The key hint line shows what the keys do for the
 * focused control.
 */
import { noteName } from "@ultragecko/pitch/notes.ts";
import type { InputEvent } from "../input";
import { runCalibration, type CalibrationResult, type CalibrationRun } from "../mics/calibration";
import { mics } from "../mics/manager";
import { SILENCE_LEVEL, type MicInfo } from "../mics/types";
import { sfx } from "../theme/sfx";
import { geckoColor, geckoName } from "@ultragecko/pitch/gecko/avatar.ts";
import { geckoPicture } from "@ultragecko/pitch/gecko/picture.ts";
import { refuse } from "../theme/ui-sounds";
import { DIFFICULTIES, MIC_OFFSET_LIMIT_MS, NAME_MAX, settings, type MicChannels, type MicSettings, CENTS_MAX, CENTS_STEP, strictnessLabel } from "../settings";
import { h } from "../ui/dom";
import { backButton, goButton, key } from "../ui/keys";
import { glassScroll } from "../ui/glass-scroll";
import { switchLook } from "../ui/switch";
import { showTip, type Tip } from "../ui/tip";
import type { Screen } from "./screen";

type Item =
  | { kind: "calibrate" }
  /** One mic's fields (`key`: its mic key). */
  | { kind: MicField; key: string }
  | { kind: "channel"; device: string }
  | { kind: "showAll" };

type MicField = "player" | "name" | "gecko" | "difficulty" | "always" | "offset";

/** What each difficulty accepts (crates/core scoring: `Difficulty::tolerance`, octave ignored). */
const DIFF_NOTE = {
  easy: "Up to 2 semitones off still counts",
  medium: "Up to 1 semitone off still counts",
  hard: "Only the right note counts",
} as const;
/** A phone's connection (mics/phones.ts `LinkMeter`), with its usual delay. */
const LINK_LABEL = { good: "Good Wi-Fi", fair: "Uneven Wi-Fi", poor: "Poor Wi-Fi" } as const;
/** The columns of the list, after the gecko and the live level (then: Channel). */
const MIC_COLUMNS: [MicField, string][] = [
  ["player", "Active"],
  ["name", "Name"],
  ["gecko", "Gecko"],
  ["difficulty", "Difficulty"],
  ["always", "Always sings"],
  ["offset", "Latency"],
];
const CHANNEL_LABEL: Record<MicChannels, string> = { L: "Left", R: "Right", both: "Both" };
const CHANNEL_ORDER: MicChannels[] = ["L", "R", "both"];

/** Inputs that are no microphone or only an alias of another device. */
const NOT_A_MIC = /^(monitor of |default\b|communications\b)/i;
/** Names that usually are microphones (sorted before line inputs and the like). */
const LIKELY_MIC = /mic|headset|webcam|camera|usb|yeti|rode|shure|sennheiser|wireless|karaoke|receiver|scarlett|focusrite|interface|blue|singstar/i;

/** One row of the input list: a phone, or a local device with its channels. */
interface Device {
  /** Device display name (phones: the mic key). */
  id: string;
  kind: "local" | "phone";
  label: string;
  /** Every mic of the device that is listed now. */
  all: MicInfo[];
  /** The mics listed (the chosen channels, plus any that is a player). */
  shown: MicInfo[];
  /** Opened stereo device: has a Channel value. */
  stereo: boolean;
  channels: MicChannels;
  /** Behind "Show all inputs" (not a microphone and no player). */
  hidden: boolean;
  connected: boolean;
  detail: string;
}

function micIcon(): HTMLElement {
  const el = h("span", "mic-icon");
  el.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  return el;
}

function parseLocal(key: string): { device: string; channel: "mono" | "L" | "R" } | null {
  const m = /^local:(.*)#(mono|L|R)$/.exec(key);
  return m ? { device: m[1], channel: m[2] as "mono" | "L" | "R" } : null;
}

export class MicSetupScreen implements Screen {
  readonly el: HTMLElement;
  private readonly m = mics();
  private items: Item[] = [];
  /** Navigation rows in layout order; a mic's line has one item per field (column). */
  private rows: Item[][] = [];
  private index = 0;
  /** Identity of the focused item, so focus survives the list changing (phones joining). */
  private focusKey = JSON.stringify({ kind: "calibrate" });
  /** The column ↑/↓ stay in, also past lines that do not have it. */
  private column: Item["kind"] = "player";
  private showAll = false;
  private devices: Device[] = [];
  private keys = h("p", "key-hint");
  private body = h("div", "mics-body");
  private help = h("div", "mics-help");
  private raf = 0;
  private unsubs: (() => void)[] = [];
  private calib: CalibrationRun | null = null;
  private calibResults: CalibrationResult[] | null = null;
  private calibPanel: HTMLElement | null = null;
  /** Scroll position of the results (kept when the screen renders again). */
  private calibScroll = 0;
  /** Connected mic keys of the last render, and when each newly connected one lit up. */
  private known: Set<string> | null = null;
  private litAt = new Map<string, number>();
  private listScroll = 0;
  /** The list keeps the focused row in view (off after scrolling with the mouse). */
  private followFocus = true;

  /** `onGecko`: opens the look of this mic's player; `at`: coming back from that. */
  constructor(
    private readonly onBack: () => void,
    private readonly onGecko: (key: string) => void,
    at?: string,
  ) {
    if (at) {
      this.focusKey = JSON.stringify({ kind: "gecko", key: at } satisfies Item);
      this.column = "gecko";
    }
    this.el = h("div", "screen mics", h("header", "screen-head", backButton(), h("h1", {}, "Microphones & players")), this.body, this.keys);
  }

  mount(): void {
    this.unsubs.push(this.m.onChange(() => this.render()));
    this.unsubs.push(settings.subscribe(() => this.render()));
    void this.m.openAll();
    this.render();
    const tick = () => {
      this.raf = requestAnimationFrame(tick);
      this.updateLive();
    };
    this.raf = requestAnimationFrame(tick);
  }

  unmount(): void {
    cancelAnimationFrame(this.raf);
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    this.calib?.cancel();
    sfx.block("calibration", false);
    void settings.flush();
    // Only the players' inputs stay open (and keep their calibrated latency).
    void this.m.closeUnassigned().catch((e: unknown) => console.error("microphones", e));
  }

  // --- model -----------------------------------------------------------------------------

  /** Phones first (easy to find among many local inputs), then this computer's inputs by device. */
  private buildDevices(): Device[] {
    const s = settings.value;
    const all = this.m.list();
    const isPlayer = (m: MicInfo) => settings.mic(m.key).player;
    const phones: Device[] = all
      .filter((m) => m.kind === "phone")
      .map((m) => ({
        id: m.key,
        kind: "phone",
        label: m.label,
        all: [m],
        shown: [m],
        stereo: false,
        channels: "L",
        hidden: false,
        connected: m.connected,
        detail: m.detail,
      }));
    const groups = new Map<string, MicInfo[]>();
    for (const m of all) {
      if (m.kind === "phone") continue;
      const name = m.device ?? parseLocal(m.key)?.device ?? m.key;
      let g = groups.get(name);
      if (!g) groups.set(name, (g = []));
      g.push(m);
    }
    const local: (Device & { tier: number; order: number })[] = [];
    let order = 0;
    for (const [name, list] of groups) {
      const chan = (m: MicInfo) => m.channel ?? parseLocal(m.key)?.channel ?? "mono";
      const stereo = list.some((m) => chan(m) === "L" || chan(m) === "R");
      const used = new Set(list.filter(isPlayer).map(chan));
      const channels: MicChannels =
        s.micChannels[name] ?? (used.has("L") && used.has("R") ? "both" : used.has("R") ? "R" : "L");
      const offered = new Set<string>(channels === "both" ? ["L", "R"] : [channels]);
      for (const c of used) offered.add(c);
      const shown = stereo ? list.filter((m) => offered.has(chan(m))) : list;
      const notMic = list.some((m) => m.monitor) || NOT_A_MIC.test(name);
      const hidden = notMic && used.size === 0;
      const tier = used.size ? 0 : hidden ? 3 : LIKELY_MIC.test(name) ? 1 : 2;
      local.push({
        id: name,
        kind: "local",
        label: name,
        all: list,
        shown,
        stereo,
        channels,
        hidden,
        connected: list.some((m) => m.connected),
        detail: list[0].detail,
        tier,
        order: order++,
      });
    }
    local.sort((a, b) => a.tier - b.tier || a.order - b.order);
    return [...phones, ...local];
  }

  private deviceOf(key: string): Device | undefined {
    return this.devices.find((d) => d.all.some((m) => m.key === key));
  }

  /** The fields a mic's line can change: an inactive mic only has its switch; a phone's name and gecko are its own. */
  private fieldsOf(m: MicInfo): MicField[] {
    if (!settings.mic(m.key).player) return ["player"];
    return ["player", ...(m.kind === "phone" ? [] : (["name", "gecko"] as const)), "difficulty", "always", "offset"];
  }

  /** Rows in visual order: calibrate; then a line per mic. */
  private buildRows(): Item[][] {
    const deviceRows = (d: Device): Item[][] =>
      d.shown.map((m, i) => [
        ...this.fieldsOf(m).map((kind): Item => ({ kind, key: m.key })),
        ...(d.stereo && i === 0 ? [{ kind: "channel", device: d.id } as Item] : []),
      ]);
    const visible = this.devices.filter((d) => !d.hidden);
    const hidden = this.devices.filter((d) => d.hidden);
    return [
      [{ kind: "calibrate" }],
      ...visible.flatMap(deviceRows),
      ...(hidden.length ? [[{ kind: "showAll" } as Item]] : []),
      ...(this.showAll ? hidden.flatMap(deviceRows) : []),
    ];
  }

  private rowOf(key: string): [number, number] {
    for (const [r, row] of this.rows.entries()) {
      const c = row.findIndex((it) => JSON.stringify(it) === key);
      if (c >= 0) return [r, c];
    }
    return [0, 0];
  }

  /** ↑/↓: the same column of the next line, or its first field where it does not have it. */
  private moveV(dir: 1 | -1): void {
    const [r] = this.rowOf(this.focusKey);
    const row = this.rows[r + dir];
    if (!row) return;
    const column = this.column;
    this.setFocus(row.find((it) => it.kind === column) ?? row[0]);
    this.column = column;
  }

  /** Tab / Shift+Tab: the next / previous field, through the whole screen (wraps). */
  private moveField(dir: 1 | -1): void {
    this.setFocus(this.items[(this.index + dir + this.items.length) % this.items.length]);
  }

  private setFocus(it: Item): void {
    this.focusKey = JSON.stringify(it);
    this.followFocus = true;
    this.column = it.kind;
    this.render();
  }

  private toggleShowAll(): void {
    this.showAll = !this.showAll;
    if (this.showAll) void this.m.openAll(true);
    this.render();
  }

  /** ←/→ (or ‹ ›): adjusts a value; refused where nothing changes (a value at its limit, one choice only). */
  private change(item: Item, dir: number, fine: boolean): void {
    const before = JSON.stringify(settings.value) + this.showAll;
    this.adjust(item, dir, fine);
    if (JSON.stringify(settings.value) + this.showAll === before) refuse();
  }

  /** Enter, Space or a click on a switch; other values go one step up. */
  private flip(item: Item): void {
    const on = item.kind === "player" ? settings.mic(item.key).player : item.kind === "always" && settings.mic(item.key).place !== null;
    this.change(item, on ? -1 : 1, false);
  }

  private adjust(item: Item, dir: number, fine: boolean): void {
    const s = settings.value;
    switch (item.kind) {
      // Switches: ← off, → on.
      case "player":
        if (settings.mic(item.key).player !== dir > 0) settings.setPlayer(item.key, this.m.info(item.key)?.label ?? item.key, dir > 0);
        break;
      case "always":
        // Refused once every place is taken.
        if ((settings.mic(item.key).place !== null) !== dir > 0) settings.setAlways(item.key, this.m.info(item.key)?.label ?? item.key, dir > 0);
        break;
      case "difficulty": {
        const { difficulty, cents } = settings.strictness(item.key);
        // → is stricter, as from Easy to Hard.
        if (cents !== null) {
          this.updateMic(item.key, { cents: Math.max(CENTS_STEP, Math.min(CENTS_MAX, cents - dir * CENTS_STEP)) });
          break;
        }
        const i = DIFFICULTIES.indexOf(difficulty);
        this.updateMic(item.key, { difficulty: DIFFICULTIES[Math.max(0, Math.min(2, i + dir))] });
        break;
      }
      case "channel": {
        const d = this.devices.find((x) => x.id === item.device);
        if (!d) break;
        const i = CHANNEL_ORDER.indexOf(d.channels);
        const next = CHANNEL_ORDER[Math.max(0, Math.min(CHANNEL_ORDER.length - 1, i + dir))];
        if (next === d.channels) break;
        const patch = next === "both" ? {} : this.movePlayers(d, next);
        settings.update({ micChannels: { ...s.micChannels, [d.id]: next }, ...patch });
        break;
      }
      case "offset": {
        const step = fine ? 5 : 25;
        const cur = settings.mic(item.key).offsetMs;
        const v = Math.max(-MIC_OFFSET_LIMIT_MS, Math.min(MIC_OFFSET_LIMIT_MS, Math.round((cur + dir * step) / step) * step));
        // One device, one delay: every channel of an input gets the same offset.
        const d = this.deviceOf(item.key);
        const mics = d ? d.all : [];
        if (!mics.length) settings.updateMic(item.key, item.key, { offsetMs: v });
        else {
          const all = { ...settings.value.mics };
          for (const m of mics) all[m.key] = { ...settings.mic(m.key, m.label), label: m.label, offsetMs: v };
          settings.update({ mics: all });
        }
        break;
      }
      case "showAll":
        this.toggleShowAll();
        break;
      default:
        break;
    }
  }

  private updateMic(key: string, patch: Partial<MicSettings>): void {
    settings.updateMic(key, this.m.info(key)?.label ?? settings.mic(key).label, patch);
  }

  /** One channel is offered now: a player on the other one moves to it with name and gecko, unless it has its own. */
  private movePlayers(d: Device, channel: "L" | "R"): { mics?: Record<string, MicSettings> } {
    const to = d.all.find((m) => (m.channel ?? parseLocal(m.key)?.channel) === channel);
    const from = d.all.find((m) => m !== to && settings.mic(m.key).player);
    if (!to || !from) return {};
    const old = settings.mic(from.key, from.label);
    const own = settings.mic(to.key, to.label);
    const moved = own.player ? own : { ...own, player: true, name: old.name, gecko: old.gecko, difficulty: old.difficulty, cents: old.cents, place: old.place };
    return { mics: { ...settings.value.mics, [from.key]: { ...old, player: false, place: null, name: "", gecko: null }, [to.key]: moved } };
  }

  // --- calibration -----------------------------------------------------------------------

  /** The connected players' mics: what the calibration measures. */
  private toCalibrate(): MicInfo[] {
    return this.m.list().filter((m) => m.connected && settings.mic(m.key).player);
  }

  /** Enter (or a click) on Calibrate: refused with no active microphone (no test tones then). */
  private startCalibration(): void {
    if (this.calib) return;
    if (!this.toCalibrate().length) {
      refuse();
      this.calibResults = []; // "No active microphone."
      this.render();
      return;
    }
    void this.calibrate();
  }

  /** Runs the latency calibration for every player's mic. `atCtxTime`: aligned start (tests). */
  calibrate(atCtxTime?: number): Promise<CalibrationResult[]> {
    if (this.calib) return this.calib.done;
    const keys = this.toCalibrate().map((m) => m.key);
    this.calibScroll = 0;
    // Interface sounds would disturb the measurement.
    sfx.block("calibration", true);
    const run = runCalibration(this.m, keys, atCtxTime);
    this.calib = run;
    this.calibResults = null;
    this.render();
    const progress = () => {
      if (this.calib !== run) return;
      const bar = this.calibPanel?.querySelector<HTMLElement>(".calib-progress > span");
      if (bar) bar.style.width = `${Math.round(run.progress() * 100)}%`;
      requestAnimationFrame(progress);
    };
    requestAnimationFrame(progress);
    const finish = () => {
      sfx.block("calibration", false);
      // Also on failure: ends the progress loop and lets calibration start again.
      if (this.calib === run) this.calib = null;
    };
    return run.done.then((results) => {
      finish();
      // What needs attention first.
      this.calibResults = [...results].sort((a, b) => Number(a.ok) - Number(b.ok));
      const measured = new Set(results.map((r) => r.key));
      for (const r of results) {
        const info = this.m.info(r.key);
        const label = info?.label ?? r.key;
        const record = {
          offsetMs: Math.round(r.offsetMs),
          spreadMs: Math.round(r.spreadMs * 10) / 10,
          heard: r.heard,
          total: r.total,
          at: Date.now(),
        };
        if (!r.ok) continue;
        settings.updateMic(r.key, label, { offsetMs: Math.round(r.offsetMs), calibration: record });
        // One device, one delay: the other channel has it too, should it become a player.
        for (const m of this.deviceOf(r.key)?.all ?? [])
          if (!measured.has(m.key)) settings.updateMic(m.key, m.label, { offsetMs: Math.round(r.offsetMs), calibration: record });
      }
      this.render();
      return results;
    }, (e: unknown) => {
      finish();
      console.error("calibration", e);
      this.render();
      return [];
    });
  }

  // --- rendering -------------------------------------------------------------------------

  private render(): void {
    const list = this.m.list();
    const now = performance.now();
    const connected = new Set(list.filter((m) => m.connected).map((m) => m.key));
    if (this.known) for (const k of connected) if (!this.known.has(k)) this.litAt.set(k, now);
    this.known = connected;
    const lit = (keys: string[]) => keys.some((key) => now - (this.litAt.get(key) ?? -1e9) < 900);
    this.devices = this.buildDevices();
    this.rows = this.buildRows();
    this.items = this.rows.flat();
    const at = this.items.findIndex((x) => JSON.stringify(x) === this.focusKey);
    // The focused item went away (no player any more, a mic unplugged): stay nearby.
    this.index = at >= 0 ? at : Math.min(this.index, this.items.length - 1);
    this.focusKey = JSON.stringify(this.items[this.index]);
    const focused = this.items[this.index];
    const isFocused = (it: Item) => JSON.stringify(it) === this.focusKey;
    const itemIndex = (it: Item) => this.items.findIndex((x) => JSON.stringify(x) === JSON.stringify(it));
    const arrows = (it: Item, value: HTMLElement | string) =>
      h(
        "span",
        "settings-value",
        h("button", { class: "arrow", tabindex: -1, onclick: (e: Event) => (e.stopPropagation(), this.change(it, -1, false)) }, "‹"),
        h("span", "value-text", value),
        h("button", { class: "arrow", tabindex: -1, onclick: (e: Event) => (e.stopPropagation(), this.change(it, 1, false)) }, "›"),
      );
    // Value controls show ‹ › (←/→ change them); text fields (names) do not.
    const value = (it: Item, label: string, text: HTMLElement | string, withArrows = true) =>
      h(
        "div",
        { class: `mic-value ${it.kind}${isFocused(it) ? " focused" : ""}`, "data-sfx": "move", onclick: (e: Event) => (e.stopPropagation(), this.focus(itemIndex(it)), it.kind === "gecko" && this.onGecko(it.key)) },
        h("span", "mic-field-label", label),
        withArrows ? arrows(it, text) : h("span", "settings-value", h("span", "value-text", text)),
      );

    // One click on a switch flips it.
    const toggle = (it: Item, label: string, on: boolean) =>
      h(
        "div",
        {
          class: `mic-value toggle ${it.kind}${on ? " on" : ""}${isFocused(it) ? " focused" : ""}`,
          role: "switch",
          "aria-checked": String(on),
          "data-sfx": on ? "back" : "confirm",
          onclick: (e: Event) => (e.stopPropagation(), this.focus(itemIndex(it)), this.flip(it)),
        },
        h("span", "mic-field-label", label),
        switchLook(on),
      );

    const calibrating = !!this.calib;
    const calibItem = h(
      "div",
      {
        class: `mic-action${isFocused({ kind: "calibrate" }) ? " focused" : ""}`,
        "data-sfx": "confirm",
        onclick: () => this.startCalibration(),
      },
      h("strong", {}, calibrating ? "Calibrating…" : "Calibrate latency"),
      h("span", {}, "Plays short test tones through the speakers; every active mic measures its delay."),
    );

    const players = new Map(this.m.players().map((p) => [p.key, p]));
    /** A cell nothing can be changed in. */
    const plain = (cls: string, text: string) => h("div", `mic-value plain ${cls}`, h("span", "value-text", text));
    const micLine = (d: Device, m: MicInfo, first: boolean) => {
      const ms = settings.mic(m.key, m.label);
      const gecko = players.get(m.key)?.gecko;
      const phone = m.kind === "phone";
      const look = gecko ? geckoName(gecko).replace(/^./, (c) => c.toUpperCase()) : "";
      const fields: Record<MicField, () => HTMLElement> = {
        player: () => toggle({ kind: "player", key: m.key }, "Active", ms.player),
        name: () => (phone ? plain("name", players.get(m.key)?.name ?? m.label) : value({ kind: "name", key: m.key }, "Name", h("span", ms.name ? "name-text" : "name-text empty", ms.name || "Player"), false)),
        gecko: () => (phone ? plain("gecko", look) : value({ kind: "gecko", key: m.key }, "Gecko", h("span", { class: "gecko-edit", title: "Change the gecko" }, look, h("small", {}, "Change ›")), false)),
        difficulty: () => value({ kind: "difficulty", key: m.key }, "Difficulty", strictnessLabel(settings.strictness(m.key))),
        always: () => toggle({ kind: "always", key: m.key }, "Always sings", ms.place !== null),
        offset: () => value({ kind: "offset", key: m.key }, "Latency", `${ms.offsetMs} ms`),
      };
      const chIt: Item = { kind: "channel", device: d.id };
      const firstIt: Item = { kind: "player", key: m.key };
      const channel = (m.channel ?? parseLocal(m.key)?.channel) === "R" ? "Right" : "Left";
      return h(
        "div",
        {
          class: `mic-row mic-line${ms.player ? " is-player" : ""}${focused && "key" in focused && focused.key === m.key ? " active" : ""}${m.connected ? "" : " offline"}${lit([m.key]) ? " lit" : ""}`,
          "data-mic": m.key,
          "data-device": d.id,
          "data-sfx": "move",
          style: gecko && `--player:${geckoColor(gecko)}`,
          onclick: () => this.focus(itemIndex(firstIt)),
        },
        h(
          "div",
          // The gecko itself opens its look, too.
          !phone && gecko ? { class: "mic-look editable", title: "Change the gecko", "data-sfx": "confirm", onclick: (e: Event) => (e.stopPropagation(), this.onGecko(m.key)) } : { class: "mic-look" },
          gecko ? geckoPicture("idle", gecko) : micIcon(),
        ),
        h(
          "div",
          { class: "mic-live", "data-key": m.key },
          h("p", "mic-source", h("span", "mic-kind", phone ? "Phone" : "Input"), " ", h("strong", {}, d.label), d.stereo && d.channels === "both" ? ` · ${channel}` : ""),
          phone ? h("span", { class: "mic-link", title: "Connection" }) : null,
          h("span", "meter", h("span", "meter-fill")),
          h("span", "mic-note", ""),
        ),
        ...MIC_COLUMNS.map(([f]) => h("div", `mic-cell ${f}`, ms.player || f === "player" ? fields[f]() : null)),
        h("div", "mic-cell channel", d.stereo && first ? value(chIt, "Channel", CHANNEL_LABEL[d.channels]) : null),
      );
    };
    const deviceRow = (d: Device) => d.shown.map((m, i) => micLine(d, m, i === 0));
    const phoneRows = this.devices.filter((d) => d.kind === "phone").flatMap(deviceRow);
    const locals = this.devices.filter((d) => d.kind === "local");
    const localRows = locals.filter((d) => !d.hidden).flatMap(deviceRow);
    const hiddenDevs = locals.filter((d) => d.hidden);
    const showAllIt: Item = { kind: "showAll" };
    const showAllRow = hiddenDevs.length
      ? h(
          "div",
          { class: `mic-showall${isFocused(showAllIt) ? " focused" : ""}`, "data-sfx": "confirm", onclick: () => (this.focus(itemIndex(showAllIt)), this.toggleShowAll()) },
          h("span", "mic-showall-mark", this.showAll ? "−" : "+"),
          h("strong", {}, this.showAll ? "Hide other inputs" : "Show all inputs"),
          h("span", {}, `${hiddenDevs.length} more: speaker loopbacks (“Monitor of …”) and aliases such as “Default”`),
        )
      : null;
    // A section's heading is also the table's head, right above its first row.
    const section = (title: string, n: number, rows: number, stereo: boolean) =>
      h(
        "div",
        `mics-section${rows ? " mics-columns" : ""}`,
        h("p", "mics-section-title", h("span", {}, title), h("span", "mics-section-count", String(n))),
        rows ? [...MIC_COLUMNS.map(([f, label]) => h("span", f, label)), h("span", "channel", stereo ? "Channel" : "")] : null,
      );

    const phoneUrl = this.m.phones.phoneUrl;
    const phones = h(
      "div",
      "phone-join",
      h("p", "board-title", "Phones as microphones"),
      h("img", { src: "/qr.svg", alt: "QR code", class: "qr" }),
      h("p", "phone-url", phoneUrl || "…"),
      h("p", "phone-hint", "Same Wi-Fi; accept the certificate warning once, enter a name, tap Start."),
    );

    // Keep the list's scroll position across re-renders (meters re-render often).
    const oldList = this.body.querySelector<HTMLElement>(".mics-list");
    if (oldList) this.listScroll = oldList.scrollTop;
    const micsList = h(
      "div",
      "mics-list",
      section("Phones", phoneRows.length, phoneRows.length, false),
      phoneRows.length ? phoneRows : h("p", "mics-empty", "No phone connected. Scan the QR code to use a phone as a microphone."),
      section("Inputs on this computer", locals.length, localRows.length, this.devices.some((d) => d.stereo)),
      localRows.length || hiddenDevs.length ? localRows : h("p", "mics-empty", "No input devices found. Plug in a microphone."),
      showAllRow,
      this.showAll ? hiddenDevs.flatMap(deviceRow) : null,
    );
    this.calibPanel = this.calib || this.calibResults ? this.buildCalibPanel(list) : null;
    showTip(this.help, this.helpText(focused));
    this.body.replaceChildren(
      h("div", "mics-lower", h(
          "div",
          "mics-table",
          calibItem,
          h("div", "mics-list-wrap", micsList, glassScroll(micsList)),
        ), h("aside", "mics-side", phones, h("div", "mics-help-card", this.help, this.micDetails(focused)))),
      ...(this.calibPanel ? [this.calibPanel] : []),
    );
    micsList.scrollTop = this.listScroll;
    const results = this.calibPanel?.querySelector<HTMLElement>(".calib-results");
    if (results) {
      results.scrollTop = this.calibScroll;
      results.addEventListener("scroll", () => (this.calibScroll = results.scrollTop), { passive: true });
    }
    this.renderKeys(focused);
    // Fill in the meters and notes now, not on the next frame: the list must be measured
    // with the layout it keeps.
    this.updateLive();
    // Mouse scrolling leaves the focused row alone until the keys move the focus again.
    const release = () => (this.followFocus = false);
    micsList.addEventListener("wheel", release, { passive: true });
    micsList.parentElement!.querySelector(".glass-track")?.addEventListener("pointerdown", release);
    if (this.followFocus) this.revealFocused(micsList);
    // Sizes still change after this (fonts, the window): keep the
    // focused row in view while it follows the keys.
    const ro = new ResizeObserver(() => {
      if (micsList.isConnected && this.followFocus) this.revealFocused(micsList);
    });
    ro.observe(micsList);
  }

  /** Scrolls the list so the focused row, border and focus ring included, is clear of the edge fades. */
  private revealFocused(list: HTMLElement): void {
    const f = list.querySelector<HTMLElement>(".focused");
    if (!f) {
      // On Calibrate, above the list.
      list.scrollTop = this.listScroll = 0;
      return;
    }
    // The whole row (scrollIntoView ignores scroll-padding here).
    const row = f.closest<HTMLElement>(".mic-row, .mic-showall") ?? f;
    const lr = list.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    // The edge fade (.glass-scroll, 1.4rem) plus a margin; the first and last rows go all the way.
    const pad = parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.4 + 6;
    const head = list.querySelector<HTMLElement>(".mics-columns")?.offsetHeight ?? 0;
    if (row === list.lastElementChild) list.scrollTop = list.scrollHeight;
    else if (row === list.querySelector(".mic-row, .mic-showall")) list.scrollTop = 0;
    else if (rr.bottom > lr.bottom - pad) list.scrollTop += rr.bottom - (lr.bottom - pad);
    else if (rr.top < lr.top + head + pad) list.scrollTop -= lr.top + head + pad - rr.top;
    this.listScroll = list.scrollTop;
  }

  private buildCalibPanel(list: MicInfo[]): HTMLElement {
    const label = (k: string) => list.find((m) => m.key === k)?.label ?? k;
    const inner = this.calib
      ? [
          h("p", "pause-label", "Calibrating"),
          h("p", "parts-title", "Listening to test tones…"),
          h("p", "phone-hint", "Keep the room quiet and the microphones where they will be used."),
          h("div", "calib-progress", h("span", {})),
          h("p", "key-hint", ...key("Esc", "Cancel", "back")),
        ]
      : [
          h("p", "pause-label", "Calibration"),
          h(
            "ul",
            "calib-results",
            (this.calibResults ?? []).map((r) =>
              h(
                "li",
                r.ok ? "ok" : "bad",
                h("strong", {}, label(r.key)),
                r.ok
                  ? h("span", {}, `${Math.round(r.offsetMs)} ms ±${r.spreadMs.toFixed(1)} · ${r.heard}/${r.total} tones · applied`)
                  : h("span", {}, `Not applied: ${r.reason}${Number.isFinite(r.offsetMs) ? ` (median ${Math.round(r.offsetMs)} ms)` : ""}`),
              ),
            ),
          ),
          (this.calibResults ?? []).length === 0 ? h("p", "phone-hint", "No active microphone. Switch one on first.") : null,
          h("div", "parts-foot", goButton("Enter", "OK", "confirm")),
          h("p", "key-hint", ...key("↑↓", "Scroll")),
        ];
    return h("div", "pause-menu", h("div", "pause-panel calib-panel", inner));
  }

  /** Key hints for the focused control. */
  private renderKeys(it: Item): void {
    const k = key;
    const lr: Record<Item["kind"], (HTMLElement | string)[]> = {
      player: k("Enter", "Active on / off", "confirm"),
      name: [...k("A–Z", "Type the name"), ...k("⌫", "Delete", "backspace")],
      gecko: k("Enter", "Change the gecko", "confirm"),
      difficulty: k("←→", "Change difficulty"),
      always: k("Enter", "Always sings on / off", "confirm"),
      calibrate: k("Enter", "Start calibration", "confirm"),
      channel: k("←→", "Left / Right / Both"),
      offset: [...k("←→", "Latency ±25 ms"), ...k("Shift", "±5 ms")],
      showAll: k("Enter", this.showAll ? "Hide other inputs" : "Show all inputs", "confirm"),
    };
    this.keys.replaceChildren(
      ...lr[it.kind],
      ...k("↑↓", "Player"),
      ...k("Tab", "Next field (Shift: previous)", "tab"),
      ...k("Esc", "Back", "back"),
    );
  }

  /** The focused mic: which one it is, its connection and what the last calibration found. */
  private micDetails(it: Item): HTMLElement | null {
    const d = "key" in it ? this.deviceOf(it.key) : it.kind === "channel" ? this.devices.find((x) => x.id === it.device) : undefined;
    const m = d && (d.all.find((x) => "key" in it && x.key === it.key) ?? d.all[0]);
    if (!m) return null;
    const { calibration: cal, place } = settings.mic(m.key);
    return h(
      "div",
      "mic-details",
      h("strong", {}, m.label),
      h("span", {}, m.detail),
      h("span", {}, cal ? `Calibrated on ${new Date(cal.at).toLocaleDateString()}: ${cal.offsetMs} ms ±${cal.spreadMs}` : "Latency not calibrated yet"),
      place !== null ? h("span", {}, `Sings every song as player ${place + 1}`) : null,
    );
  }

  private helpText(it: Item): Tip {
    switch (it.kind) {
      case "player":
        return "Active microphones are players: before each song up to nine of them join, on their phone or on this computer. Hum into a mic to find it: its line lights up. Phones are active as soon as they connect; they have the same switch.";
      case "name":
        return "Type to change the name (Backspace deletes).";
      case "gecko":
        return "How this player looks: colour, pattern and crest. Until you change it, the name decides. On a phone it is chosen there.";
      case "difficulty":
      {
        const s = settings.strictness(it.key);
        const means = s.cents !== null ? `A note counts up to ${s.cents} cents too high or too low (100 cents are a semitone)` : DIFF_NOTE[s.difficulty];
        const about = "How close a sung note must be to count; the octave never matters.";
        if (s.cents !== null) return [about, [{ name: strictnessLabel(s), text: `${means}.`, on: true }]];
        return [about, DIFFICULTIES.map((d) => ({ name: strictnessLabel({ difficulty: d, cents: null }), text: `${DIFF_NOTE[d]}.`, on: d === s.difficulty }))];
      }
      case "always":
        return "Sings every song without being asked, always in the same place. The others can still join the places left.";
      case "calibrate":
        return "Measures each mic's delay (speakers/TV, room, phone) and applies it when the measurement is consistent. Turn the volume up to normal singing level.";
      case "channel":
      {
        const now = this.devices.find((d) => d.id === it.device)?.channels;
        return [
          "Which channels of this stereo input are microphones.",
          [
            { name: "Left or Right", text: "One mic. Most stereo inputs carry the same signal twice.", on: now === "L" || now === "R" },
            { name: "Both", text: "Two mics, one per channel, such as a karaoke receiver with two wireless mics.", on: now === "both" },
          ],
        ];
      }
      case "offset":
        return "Latency subtracted from this input's timing. ←/→ 25 ms, Shift 5 ms. Kept per device, so a phone or USB mic gets it back next time.";
      case "showAll":
        return "Inputs that are usually not microphones: loopbacks of the speakers (“Monitor of …”) and aliases of other devices. Open them if a mic hides there.";
    }
  }

  /** Meters, notes and the "identify" glow, every animation frame. */
  private updateLive(): void {
    const now = performance.now();
    this.body.querySelectorAll<HTMLElement>("[data-key]").forEach((el) => {
      const key = el.dataset.key;
      const live = key ? this.m.live(key) : undefined;
      const fresh = live && now - live.lastFrameAt < 1000;
      const db = live ? 20 * Math.log10(Math.max(live.level, 1e-6)) : -100;
      const level = fresh ? Math.max(0, Math.min(1, (db + 60) / 50)) : 0;
      const fill = el.querySelector<HTMLElement>(".meter-fill");
      if (fill) fill.style.width = `${Math.round(level * 100)}%`;
      const voice = !!fresh && live.midi !== null && now - live.lastSoundAt < 250 && live.level >= SILENCE_LEVEL;
      const note = el.querySelector<HTMLElement>(".mic-note");
      if (note) note.textContent = voice && live?.midi != null ? noteName(live.midi).name : fresh ? "–" : "no signal";
      el.classList.toggle("voice", voice);
      const conn = el.querySelector<HTMLElement>(".mic-link");
      if (conn && key) {
        const l = this.m.phones.link(key);
        conn.textContent = l ? `${LINK_LABEL[l.quality]} · ${Math.round(l.delayMs)} ms` : "";
        conn.dataset.quality = l?.quality ?? "";
      }
    });
  }

  private focus(i: number): void {
    if (i < 0) return;
    this.setFocus(this.items[i]);
  }

  handleInput(e: InputEvent): boolean {
    if (this.calib) {
      if (e.action === "back") {
        this.calib.cancel();
        this.calib = null;
        sfx.block("calibration", false);
        this.render();
      }
      return true;
    }
    if (this.calibResults) {
      if (e.action === "confirm" || e.action === "back") {
        this.calibResults = null;
        this.render();
      } else if (e.action === "up" || e.action === "down") {
        const results = this.calibPanel?.querySelector<HTMLElement>(".calib-results");
        results?.scrollBy({ top: (e.action === "up" ? -0.4 : 0.4) * results.clientHeight });
      }
      return true;
    }
    const it = this.items[this.index];
    if (it.kind === "name" && (e.text !== undefined || e.action === "backspace")) {
      const cur = settings.mic(it.key).name;
      const next = e.text !== undefined ? (cur + e.text).slice(0, NAME_MAX) : cur.slice(0, -1);
      this.updateMic(it.key, { name: next });
      return true;
    }
    if (e.text === " " && (it.kind === "player" || it.kind === "always")) {
      if (!e.repeat) this.flip(it);
      return true;
    }
    switch (e.action) {
      case "up":
        this.moveV(-1);
        return true;
      case "down":
        this.moveV(1);
        return true;
      case "tab":
        this.moveField(e.fine ? -1 : 1);
        return true;
      case "left":
      case "right":
        // These have no value: ←/→ are refused there.
        if (it.kind !== "name" && it.kind !== "gecko" && it.kind !== "calibrate") this.change(it, e.action === "left" ? -1 : 1, e.fine);
        else refuse();
        return true;
      case "confirm":
        if (it.kind === "calibrate") this.startCalibration();
        else if (it.kind === "offset") refuse(); // ←/→ only
        else if (it.kind === "showAll") this.toggleShowAll();
        else if (it.kind === "gecko") this.onGecko(it.key);
        // Enter on a name finishes it: on to the gecko.
        else if (it.kind === "name") this.moveField(1);
        else if (!e.repeat) this.flip(it);
        return true;
      case "back":
      case "menu":
        this.onBack();
        return true;
      default:
        return false;
    }
  }
}
