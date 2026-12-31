/**
 * Microphones & players: a player is a microphone (local inputs and phones). Each mic has a
 * line with its live level and an Active switch; an active one is a player, lit up, with a
 * name (phones: the one entered on the phone), a difficulty and an "Always sings" switch
 * (sings every song, as a gecko of its own, instead of being asked); each input its channels
 * and latency offset. Above the list the automatic latency calibration, on the right the QR
 * code for phones.
 *
 * "Identify": a mic's line lights up while it hears a voice, so passing mics around is easy:
 * hum and see which line reacts.
 *
 * Inputs: one row per device. A stereo device has a Channel value (Left / Right / Both:
 * most stereo inputs carry one mic twice, a karaoke receiver two mics on L/R) instead of a
 * row per channel. Players' devices come first, then likely microphones, then the rest;
 * inputs that are not microphones ("Monitor of …" loopbacks, the "Default" alias) wait
 * behind a "Show all inputs" row unless one is a player.
 *
 * Keyboard: ↑/↓ move through the lines (keeping the field), Tab / Shift+Tab go to the next /
 * previous field, ←/→ change the focused value (switches: also Enter and Space); typing edits a focused name, Enter starts
 * the calibration, Esc goes back. No wrapping on ↑/↓. The key hint line shows what the keys
 * do for the focused control.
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
import { DIFFICULTIES, MIC_OFFSET_LIMIT_MS, NAME_MAX, settings, type MicChannels, type MicSettings } from "../settings";
import { h } from "../ui/dom";
import { glassScroll } from "../ui/glass-scroll";
import { switchLook } from "../ui/switch";
import type { Screen } from "./screen";

type Item =
  | { kind: "calibrate" }
  /** One mic's fields (`key`: its mic key). */
  | { kind: MicField; key: string }
  | { kind: "channel"; device: string }
  /** A phone's or an input device's latency (`key`: the phone's / the device's first mic). */
  | { kind: "offset"; key: string }
  | { kind: "showAll" };

type MicField = "player" | "name" | "gecko" | "difficulty" | "always";

const DIFF_LABEL = { easy: "Easy", medium: "Medium", hard: "Hard" } as const;
/** What each difficulty accepts (crates/core scoring: `Difficulty::tolerance`, octave ignored). */
const DIFF_NOTE = {
  easy: "Up to 2 semitones off still counts",
  medium: "Up to 1 semitone off still counts",
  hard: "Only the right note counts",
} as const;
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
  /** Column kept while moving up/down where the row has no field of the same kind. */
  private col = 0;
  private showAll = false;
  private devices: Device[] = [];
  private keys = h("p", "key-hint");
  private body = h("div", "mics-body");
  private help = h("p", "mics-help");
  private raf = 0;
  private unsubs: (() => void)[] = [];
  private calib: CalibrationRun | null = null;
  private calibResults: CalibrationResult[] | null = null;
  private calibPanel: HTMLElement | null = null;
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
    if (at) this.focusKey = JSON.stringify({ kind: "gecko", key: at } satisfies Item);
    this.el = h("div", "screen mics", h("header", "screen-head", h("h1", {}, "Microphones & players")), this.body, this.keys);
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

  /** Mics in list order: phones, then the shown channels of visible inputs. */
  private listed(): MicInfo[] {
    return this.devices.filter((d) => !d.hidden || this.showAll).flatMap((d) => d.shown);
  }

  private deviceOf(key: string): Device | undefined {
    return this.devices.find((d) => d.all.some((m) => m.key === key));
  }

  /** The fields of a mic's line: an inactive mic only has its switch; phones have their name and gecko. */
  private fieldsOf(m: MicInfo): MicField[] {
    if (!settings.mic(m.key).player) return ["player"];
    return ["player", ...(m.kind === "phone" ? [] : (["name", "gecko"] as const)), "difficulty", "always"];
  }

  /** Rows in visual order: calibrate; each input's mics, then its own values. */
  private buildRows(): Item[][] {
    const deviceRows = (d: Device): Item[][] => [
      ...d.shown.map((m) => this.fieldsOf(m).map((kind): Item => ({ kind, key: m.key }))),
      [...(d.stereo ? [{ kind: "channel", device: d.id } as Item] : []), { kind: "offset", key: d.shown[0]?.key ?? d.all[0].key }],
    ];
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

  /** ↑/↓: next row in the layout: the same field where the row has it, else the same column. */
  private moveV(dir: 1 | -1): void {
    const [r] = this.rowOf(this.focusKey);
    const nr = Math.max(0, Math.min(this.rows.length - 1, r + dir));
    if (nr === r) return;
    const row = this.rows[nr];
    const col = this.col;
    this.setFocus(row.find((it) => it.kind === this.items[this.index].kind) ?? row[Math.min(col, row.length - 1)]);
    this.col = col;
  }

  /** Tab / Shift+Tab: the next / previous field, through the whole screen (wraps). */
  private moveField(dir: 1 | -1): void {
    this.setFocus(this.items[(this.index + dir + this.items.length) % this.items.length]);
  }

  private setFocus(it: Item): void {
    this.focusKey = JSON.stringify(it);
    this.followFocus = true;
    this.col = this.rowOf(this.focusKey)[1];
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
        // Four places: a fifth player is refused.
        if ((settings.mic(item.key).place !== null) !== dir > 0) settings.setAlways(item.key, this.m.info(item.key)?.label ?? item.key, dir > 0);
        break;
      case "difficulty": {
        const i = DIFFICULTIES.indexOf(settings.mic(item.key).difficulty);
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
        const step = fine ? 1 : 5;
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

  /** One channel is offered now: a player on the other one moves to it, unless it has its own. */
  private movePlayers(d: Device, channel: "L" | "R"): { mics?: Record<string, MicSettings> } {
    const to = d.all.find((m) => (m.channel ?? parseLocal(m.key)?.channel) === channel);
    const from = d.all.find((m) => m !== to && settings.mic(m.key).player);
    if (!to || !from) return {};
    const old = settings.mic(from.key, from.label);
    const own = settings.mic(to.key, to.label);
    const moved = own.player ? own : { ...own, player: true, name: old.name, gecko: old.gecko, difficulty: old.difficulty, place: old.place };
    return { mics: { ...settings.value.mics, [from.key]: { ...old, player: false, place: null }, [to.key]: moved } };
  }

  // --- calibration -----------------------------------------------------------------------

  /** Enter (or a click) on Calibrate: refused with no connected microphone (no test tones then). */
  private startCalibration(): void {
    if (this.calib) return;
    if (!this.listed().some((m) => m.connected)) {
      refuse();
      this.calibResults = []; // "No connected microphone."
      this.render();
      return;
    }
    void this.calibrate();
  }

  /** Runs the latency calibration for every connected mic. `atCtxTime`: aligned start (tests). */
  calibrate(atCtxTime?: number): Promise<CalibrationResult[]> {
    if (this.calib) return this.calib.done;
    const keys = this.listed()
      .filter((m) => m.connected)
      .map((m) => m.key);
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
      this.calibResults = results;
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
        if (r.ok) settings.updateMic(r.key, label, { offsetMs: Math.round(r.offsetMs), calibration: record });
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
    const value = (it: Item, label: string, text: HTMLElement | string, note?: string, withArrows = true) =>
      h(
        "div",
        { class: `mic-value ${it.kind}${isFocused(it) ? " focused" : ""}`, "data-sfx": "move", onclick: (e: Event) => (e.stopPropagation(), this.focus(itemIndex(it)), it.kind === "gecko" && this.onGecko(it.key)) },
        h("span", "mic-field-label", label),
        withArrows ? arrows(it, text) : h("span", "settings-value", h("span", "value-text", text)),
        note ? h("small", {}, note) : null,
      );

    // One click on a switch flips it.
    const toggle = (it: Item, label: string, on: boolean, note?: string) =>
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
        note ? h("small", {}, note) : null,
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
      h("span", {}, "Plays short test tones through the speakers; every connected mic measures its delay."),
    );

    const players = new Map(this.m.players().map((p) => [p.key, p]));
    const micLine = (d: Device, m: MicInfo) => {
      const ms = settings.mic(m.key, m.label);
      const gecko = players.get(m.key)?.gecko;
      const fields: Record<MicField, () => HTMLElement> = {
        player: () => toggle({ kind: "player", key: m.key }, "Active", ms.player),
        name: () => value({ kind: "name", key: m.key }, "Name", h("span", ms.name ? "name-text" : "name-text empty", ms.name || "Player"), undefined, false),
        gecko: () => value({ kind: "gecko", key: m.key }, "Gecko", gecko ? geckoName(gecko).replace(/^./, (c) => c.toUpperCase()) : "", undefined, false),
        difficulty: () => value({ kind: "difficulty", key: m.key }, "Difficulty", DIFF_LABEL[ms.difficulty]),
        always: () => toggle({ kind: "always", key: m.key }, "Always sings", ms.place !== null, ms.place === null ? undefined : `as player ${ms.place + 1}`),
      };
      return h(
        "div",
        { class: `mic-line${ms.player ? " is-player" : ""}`, "data-mic": m.key, style: gecko && `--player:${geckoColor(gecko)}` },
        h("div", "mic-look", gecko ? geckoPicture("idle", gecko) : micIcon()),
        h(
          "div",
          { class: "mic-live", "data-key": m.key },
          d.stereo ? h("span", "mic-chan", (m.channel ?? parseLocal(m.key)?.channel) === "R" ? "R" : "L") : null,
          h("span", "meter", h("span", "meter-fill")),
          h("span", "mic-note", ""),
        ),
        h("div", "mic-fields", this.fieldsOf(m).map((f) => fields[f]())),
      );
    };

    const deviceRow = (d: Device) => {
      const offsetKey = d.shown[0]?.key ?? d.all[0].key;
      const offIt: Item = { kind: "offset", key: offsetKey };
      const chIt: Item = { kind: "channel", device: d.id };
      const ms = settings.mic(offsetKey, d.label);
      const cal = ms.calibration;
      const rowFocused = isFocused(offIt) || isFocused(chIt) || d.shown.some((m) => this.fieldsOf(m).some((kind) => isFocused({ kind, key: m.key })));
      const first: Item = d.shown[0] ? { kind: "player", key: d.shown[0].key } : offIt;
      return h(
        "div",
        {
          class: `mic-row${rowFocused ? " active" : ""}${d.connected ? "" : " offline"}${lit(d.all.map((m) => m.key)) ? " lit" : ""}`,
          "data-device": d.id,
          "data-sfx": "move",
          onclick: () => this.focus(itemIndex(first)),
        },
        h(
          "div",
          "mic-row-name",
          h("span", "mic-kind", d.kind === "phone" ? "Phone" : "Input"),
          h("strong", {}, d.label),
          h("small", {}, d.detail),
        ),
        h(
          "div",
          "mic-values",
          d.stereo ? value(chIt, "Channel", CHANNEL_LABEL[d.channels], d.channels === "both" ? "two mics" : "one mic") : null,
          value(offIt, "Latency", `${ms.offsetMs} ms`, cal ? `calibrated ${cal.offsetMs} ms ±${cal.spreadMs}` : "not calibrated"),
        ),
        d.shown.map((m) => micLine(d, m)),
      );
    };
    const phoneRows = this.devices.filter((d) => d.kind === "phone").map(deviceRow);
    const locals = this.devices.filter((d) => d.kind === "local");
    const localRows = locals.filter((d) => !d.hidden).map(deviceRow);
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
    const section = (title: string, n: number) => h("p", "mics-section", title, h("span", "mics-section-count", String(n)));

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
      calibItem,
      section("Phones", phoneRows.length),
      phoneRows.length ? phoneRows : h("p", "mics-empty", "No phone connected. Scan the QR code to use a phone as a microphone."),
      section("Inputs on this computer", locals.length),
      localRows.length || hiddenDevs.length ? localRows : h("p", "mics-empty", "No input devices found. Plug in a microphone."),
      showAllRow,
      this.showAll ? hiddenDevs.map(deviceRow) : null,
    );
    this.calibPanel = this.calib || this.calibResults ? this.buildCalibPanel(list) : null;
    this.help.textContent = this.helpText(focused);
    this.body.replaceChildren(
      h("div", "mics-lower", h("div", "mics-list-wrap", micsList, glassScroll(micsList)), h("aside", "mics-side", phones, h("div", "mics-help-card", this.help))),
      ...(this.calibPanel ? [this.calibPanel] : []),
    );
    micsList.scrollTop = this.listScroll;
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
    if (!f) return;
    // The whole row (scrollIntoView ignores scroll-padding here).
    const row = f.closest<HTMLElement>(".mic-row, .mic-showall, .mic-action") ?? f;
    const lr = list.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    // The edge fade (.glass-scroll, 1.4rem) plus a margin; the first and last rows go all the way.
    const pad = parseFloat(getComputedStyle(document.documentElement).fontSize) * 1.4 + 6;
    if (row === list.lastElementChild) list.scrollTop = list.scrollHeight;
    else if (row === list.firstElementChild) list.scrollTop = 0;
    else if (rr.bottom > lr.bottom - pad) list.scrollTop += rr.bottom - (lr.bottom - pad);
    else if (rr.top < lr.top + pad) list.scrollTop -= lr.top + pad - rr.top;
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
          h("p", "key-hint", h("kbd", {}, "Esc"), " Cancel"),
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
          (this.calibResults ?? []).length === 0 ? h("p", "phone-hint", "No connected microphone.") : null,
          h("p", "key-hint", h("kbd", {}, "Enter"), " OK"),
        ];
    return h("div", "pause-menu", h("div", "pause-panel calib-panel", inner));
  }

  /** Key hints for the focused control. */
  private renderKeys(it: Item): void {
    const k = (key: string, label: string) => [h("kbd", {}, key), ` ${label}  `];
    const lr: Record<Item["kind"], (HTMLElement | string)[]> = {
      player: k("Enter", "Active on / off"),
      name: [...k("A–Z", "Type the name"), ...k("⌫", "Delete")],
      gecko: k("Enter", "Change the gecko"),
      difficulty: k("←→", "Change difficulty"),
      always: k("Enter", "Always sings on / off"),
      calibrate: k("Enter", "Start calibration"),
      channel: [...k("←→", "Left / Right / Both"), ...k("Enter", "Calibrate all")],
      offset: [...k("←→", "Latency ±5 ms"), ...k("Shift", "±1 ms"), ...k("Enter", "Calibrate all")],
      showAll: k("Enter", this.showAll ? "Hide other inputs" : "Show all inputs"),
    };
    this.keys.replaceChildren(
      ...lr[it.kind],
      h("kbd", {}, "Tab"),
      " ",
      ...k("Shift Tab", "Next / previous field"),
      ...k("↑↓", "Move"),
      ...k("Esc", "Back"),
    );
  }

  private helpText(it: Item): string {
    switch (it.kind) {
      case "player":
        return "Active microphones are players: before each song up to four of them join, on their phone or on this computer. Hum into a mic to find it: its line lights up. Phones are active as soon as they connect; they have the same switch.";
      case "name":
        return "Type to change the name (Backspace deletes).";
      case "gecko":
        return "How this player looks: colour, pattern and crest. Until you change it, the name decides. On a phone it is chosen there.";
      case "difficulty":
        return `How close a sung note must be to count; the octave never matters. ${DIFF_LABEL[settings.mic(it.key).difficulty]}: ${DIFF_NOTE[settings.mic(it.key).difficulty]}.`;
      case "always":
        return "Sings every song without being asked, always in the same place. The others can still join the places left. Up to four players.";
      case "calibrate":
        return "Measures each mic's delay (speakers/TV, room, phone) and applies it when the measurement is consistent. Turn the volume up to normal singing level.";
      case "channel":
        return "Which channels of this stereo input are microphones. Left or Right: one mic (most stereo inputs carry the same signal twice). Both: two mics, one per channel, e.g. a karaoke receiver with two wireless mics.";
      case "offset":
        return "Latency subtracted from this input's timing. ←/→ 5 ms, Shift 1 ms. Kept per device, so a phone or USB mic gets it back next time.";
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
        if (it.kind === "calibrate" || it.kind === "offset" || it.kind === "channel") this.startCalibration();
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
