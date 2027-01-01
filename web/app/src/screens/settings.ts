/** Settings screen: a vertical list of adjustable items, operated with arrows/Enter/Esc. */
import { api, ApiError, type LibraryInfo } from "../api";
import type { InputEvent } from "../input";
import { chooseFolder, FOLDER_HINT, scanning, shortPath, songsText } from "../library";
import { AV_OFFSET_LIMIT_MS, QUEUE_COUNTDOWNS_S, QUEUE_SLOTS_LIMIT, settings, type Settings } from "../settings";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import type { Screen } from "./screen";

/** What a row shows besides the settings: the song library's state. */
interface View {
  lib: LibraryInfo | null;
  /** Outcome of the last library action (shown in the help), or null. */
  libNote: string | null;
}

interface Item {
  label: string;
  /** Starts a new group (heading above the row). */
  group?: string;
  /** Opens a sub-screen instead of adjusting a value. */
  link?: LinkName;
  /** Enter (or a click) runs this instead of adjusting a value. */
  action?: "changeFolder" | "rescan";
  /** Shows a value only (nothing to adjust). */
  info?: boolean;
  help: string | ((v: View) => string);
  value(s: Settings, v: View): string;
  /** dir = −1/+1; fine = smaller steps. */
  adjust(dir: number, fine: boolean): void;
}

/** Sub-screens opened from the list. */
export type LinkName = "mics" | "previewResults" | "previewSounds" | "previewGeckos";

const libHelp = (text: string) => (v: View) => {
  const parts = [text];
  if (v.lib?.source === "command_line") parts.push("Started with --library: that folder is used for this run only. A folder chosen here is saved for the next start.");
  if (v.libNote) parts.push(v.libNote);
  return parts.join("\n\n");
};

/** The song library (see library.ts). */
const LIBRARY_ITEMS: Item[] = [
  {
    group: "Library",
    label: "Song folder",
    action: "changeFolder",
    help: (v) =>
      libHelp(
        v.lib?.path
          ? `${v.lib.roots.join("\n")}\n\n${v.lib.status === "unavailable" ? `${v.lib.problem?.message ?? "It cannot be opened."}\n\n` : ""}Enter: pick another song folder. ${FOLDER_HINT} The song list switches to it at once; queued songs that are not in it are removed.`
          : `No song folder yet. Enter: choose one. ${FOLDER_HINT}`,
      )(v),
    value: (_s, v) => (v.lib?.path ? shortPath(v.lib.path) : "None"),
    adjust: () => {},
  },
  {
    label: "Songs",
    info: true,
    help: (v) =>
      libHelp(
        scanning(v.lib)
          ? "Looking for new and changed songs in the folder. The song list fills in while this runs."
          : ["Songs found in the folder at the last scan (duplicates counted once).", loudnessProgress(v.lib)].filter(Boolean).join("\n\n"),
      )(v),
    value: (_s, v) => songsText(v.lib),
    adjust: () => {},
  },
  {
    label: "Rescan now",
    action: "rescan",
    help: libHelp("Look for added, changed and removed songs now (this also happens every time the game starts)."),
    value: (_s, v) => (scanning(v.lib) ? "Scanning…" : "Rescan ›"),
    adjust: () => {},
  },
];

const MICS_ITEM: Item = {
  label: "Microphones & players",
  link: "mics",
  help: "Choose which microphones are active, who always sings, and each player's name, difficulty and latency (Enter).",
  value: (s) => {
    const n = Object.values(s.mics).filter((m) => m.player).length;
    return `${n || "None"} active ›`;
  },
  adjust: () => {},
};

/** The party song queue (see queue/). */
const QUEUE_ITEMS: Item[] = [
  {
    group: "Party queue",
    label: "Song queue",
    help: "Guests pick songs on their phones (the QR code under Microphones) and the game plays them in order. Off: phones can still browse songs.",
    value: (s) => (s.queueEnabled ? "On" : "Off"),
    adjust: () => settings.update({ queueEnabled: !settings.value.queueEnabled }),
  },
  {
    label: "Queue auto-advance",
    help: "After the results, start the next queued song after a countdown (any key cancels).",
    value: (s) => (s.queueAutoAdvance ? "On" : "Off"),
    adjust: () => settings.update({ queueAutoAdvance: !settings.value.queueAutoAdvance }),
  },
  {
    label: "Time between songs",
    help: "How long that countdown takes, once the scores are shown: time to change singers and join the next song.",
    value: (s) => `${s.queueCountdownS} s`,
    adjust: (dir) => settings.update({ queueCountdownS: cycle(QUEUE_COUNTDOWNS_S, settings.value.queueCountdownS, dir) }),
  },
  {
    label: "Songs per guest",
    help: "How many songs one guest may have waiting in the queue at a time, and how many votes they have to move other songs up (a vote comes back once its song was sung). Auto: about 12 songs shared out between the phones that are here, 1 to 5 each.",
    value: (s) => (s.queueSlots ? String(s.queueSlots) : "Auto"),
    adjust: (dir) => settings.update({ queueSlots: Math.max(0, Math.min(QUEUE_SLOTS_LIMIT, settings.value.queueSlots + dir)) }),
  },
];

const cycle = <T,>(list: readonly T[], cur: T, dir: number): T => list[(list.indexOf(cur) + dir + list.length) % list.length];
const EFFECT_LABEL = { off: "Off", subtle: "Subtle", full: "Full" } as const;
const SOUND_LABEL = { off: "Off", subtle: "Subtle", normal: "Normal" } as const;

/** Look and sound (theme/). */
const LOOK_ITEMS: Item[] = [
  {
    group: "Look & sound",
    label: "Effects",
    help: "Animations: sparks, fireflies for golden notes, flickering signs, the score counting up. Subtle keeps a few, Off shows none. Never over the lyrics.",
    value: (s) => EFFECT_LABEL[s.effects],
    adjust: (dir) => settings.update({ effects: cycle(["off", "subtle", "full"] as const, settings.value.effects, dir) }),
  },
  {
    label: "Interface sounds",
    help: "Short sounds for moving, choosing and going back in the menus. Silent while singing (only the song's title sign buzzes on before it starts) and during the latency calibration.",
    value: (s) => SOUND_LABEL[s.uiSounds],
    adjust: (dir) => settings.update({ uiSounds: cycle(["off", "subtle", "normal"] as const, settings.value.uiSounds, dir) }),
  },
  {
    label: "Encouraging lines",
    help: "A small line under every end title on the results screen (the three lowest pick one of several).",
    value: (s) => (s.rankSublines ? "On" : "Off"),
    adjust: () => settings.update({ rankSublines: !settings.value.rankSublines }),
  },
];

/** Previews for trying out the end titles, sounds and geckos, and the update check. */
const ADVANCED_ITEMS: Item[] = [
  {
    group: "Advanced",
    label: "Check for updates",
    help: "At every start, ask GitHub whether a newer ultragecko is out; song select then shows a small note. The request carries nothing about you, this computer or your songs. Nothing is downloaded or installed: you get a link to the download page.",
    value: (s) => (s.checkForUpdates ? "On" : "Off"),
    adjust: () => settings.update({ checkForUpdates: !settings.value.checkForUpdates }),
  },
  {
    label: "Preview results",
    link: "previewResults",
    help: "The results screen with made-up scores: ←/→ step through every end title from Hibernating to Ultragecko with its animation and sound, ↑/↓ change the number of players. Nothing is saved.",
    value: () => "Open ›",
    adjust: () => {},
  },
  {
    label: "Preview sounds",
    link: "previewSounds",
    help: "Every interface sound by name, including the results count-up and closing chord for each end title.",
    value: () => "Open ›",
    adjust: () => {},
  },
  {
    label: "Preview geckos",
    link: "previewGeckos",
    help: "One gecko in every pose, to try out colours, patterns and the crest, and to see which gecko a name gets. Nothing is saved.",
    value: () => "Open ›",
    adjust: () => {},
  },
];

const items: Item[] = [
  ...LIBRARY_ITEMS,
  {
    group: "Game",
    label: "A/V offset",
    help: "Increase if notes, lyrics and video appear late compared to the music (TVs often need 30–120 ms). Shift + ←/→ for 1 ms steps.",
    value: (s) => `${s.avOffsetMs > 0 ? "+" : ""}${s.avOffsetMs} ms`,
    adjust: (dir, fine) => {
      const step = fine ? 1 : 5;
      const v = Math.round((settings.value.avOffsetMs + dir * step) / step) * step;
      settings.update({ avOffsetMs: Math.max(-AV_OFFSET_LIMIT_MS, Math.min(AV_OFFSET_LIMIT_MS, v)) });
    },
  },
  {
    label: "Preview volume",
    help: "Volume of the song preview in song select.",
    value: (s) => `${Math.round(s.previewVolume * 100)} %`,
    adjust: (dir) => settings.update({ previewVolume: Math.round(settings.value.previewVolume * 10 + dir) / 10 }),
  },
  {
    label: "Even out song volume",
    help: (v) => {
      const parts = ["Plays every song at about the same loudness, so the volume needs no adjusting between songs (from the next song on)."];
      const m = loudnessProgress(v.lib);
      if (m) parts.push(`${m}. Songs not measured yet play at their own volume.`);
      return parts.join("\n\n");
    },
    value: (s) => (s.evenVolume ? "On" : "Off"),
    adjust: () => settings.update({ evenVolume: !settings.value.evenVolume }),
  },
  {
    label: "Pitch dot",
    help: "A small dot on each lane's time line shows the pitch you are singing right now, also before a line starts, so you can find your first note.",
    value: (s) => (s.pitchDot ? "On" : "Off"),
    adjust: () => settings.update({ pitchDot: !settings.value.pitchDot }),
  },
  {
    label: "Smooth pitch dot",
    help: "On: the dot glides along at your exact pitch, so on Easy and Medium a note can count although the dot is beside its tube. Off: the dot stays inside the tube for as long as the note counts. Scoring is the same.",
    value: (s) => (s.smoothPitchDot ? "On" : "Off"),
    adjust: () => settings.update({ smoothPitchDot: !settings.value.smoothPitchDot }),
  },
  {
    label: "Precise difficulty",
    help: "On: each player gets a limit in cents (100 cents are a semitone) in place of Easy, Medium or Hard: how far a sung note may be off and still count. Set it under Microphones & players. Highscores show the limit.",
    value: (s) => (s.preciseDifficulty ? "On" : "Off"),
    adjust: () => settings.update({ preciseDifficulty: !settings.value.preciseDifficulty }),
  },
  MICS_ITEM,
  ...LOOK_ITEMS,
  ...QUEUE_ITEMS,
  ...ADVANCED_ITEMS,
];

/** "Measuring loudness: 312 of 1,339" while the server measures songs after a scan, else null. */
function loudnessProgress(lib: LibraryInfo | null): string | null {
  const m = lib?.scan?.loudness;
  if (!m?.running || !m.total) return null;
  return `Measuring loudness: ${m.done.toLocaleString("en")} of ${m.total.toLocaleString("en")}`;
}

/**
 * ←/→ (or ‹ ›) on a row: adjusts its value; refused where nothing changes (a value at its
 * limit, a row with no value to change: links, actions, the song count).
 */
function change(item: Item, dir: number, fine: boolean): void {
  if (item.link || item.action || item.info) return refuse();
  const before = JSON.stringify(settings.value);
  item.adjust(dir, fine);
  if (JSON.stringify(settings.value) === before) refuse();
}

export class SettingsScreen implements Screen {
  readonly el: HTMLElement;
  private index = 0;
  private rows: HTMLElement[] = [];
  private help = h("p", "settings-help");
  private unsub: (() => void) | null = null;
  private view: View = { lib: null, libNote: null };
  private libTimer = 0;
  private mounted = false;
  private libBusy = false;

  constructor(
    private readonly onBack: () => void,
    private readonly links: Partial<Record<LinkName, () => void>> = {},
    /** Start on this link's row (coming back from its sub-screen). */
    from?: LinkName,
    /** The song folder was switched (song select must load the new library). */
    private readonly onLibraryChanged: () => void = () => {},
  ) {
    if (from) this.index = Math.max(0, items.findIndex((it) => it.link === from));
    this.rows = items.map((item, i) =>
      h(
        "li",
        {
          class: `settings-row${item.group ? " first" : ""}${item.link || item.action || item.info ? " fixed" : ""}`,
          "data-group": item.group ?? null,
          // A click opens a link or runs an action; elsewhere it only selects the row.
          "data-sfx": item.link || item.action ? "confirm" : "move",
          onclick: () => {
            this.focus(i);
            if (item.link) this.open(item.link);
            else if (item.action) this.run(item.action);
          },
        },
        h("span", "settings-label", item.label),
        h(
          "span",
          "settings-value",
          h("button", { class: "arrow", tabindex: -1, onclick: () => change(item, -1, false) }, "‹"),
          h("span", "value-text"),
          h("button", { class: "arrow", tabindex: -1, onclick: () => change(item, 1, false) }, "›"),
        ),
      ),
    );
    this.el = h(
      "div",
      "screen settings",
      h("header", "screen-head", h("h1", {}, "Settings")),
      h("div", "settings-body", h("ul", "settings-list", this.rows), h("aside", "settings-side", this.help)),
      h("p", "key-hint", h("kbd", {}, "↑↓"), " Select  ", h("kbd", {}, "←→"), " Change  ", h("kbd", {}, "Esc"), " Back"),
    );
  }

  mount(): void {
    this.mounted = true;
    this.unsub = settings.subscribe(() => this.render());
    this.render();
    this.pollLibrary();
  }

  unmount(): void {
    this.mounted = false;
    clearTimeout(this.libTimer);
    this.unsub?.();
    void settings.flush();
  }

  /** Keeps the Library rows current (faster while a scan runs). */
  private pollLibrary(): void {
    clearTimeout(this.libTimer);
    void api
      .library()
      .then((lib) => {
        this.view.lib = lib;
        if (this.mounted) this.render();
      })
      .catch(() => {})
      .finally(() => {
        if (this.mounted) this.libTimer = window.setTimeout(() => this.pollLibrary(), scanning(this.view.lib) ? 400 : 2000);
      });
  }

  private run(action: NonNullable<Item["action"]>): void {
    if (action === "changeFolder") void this.changeFolder();
    else void this.rescan();
  }

  private async changeFolder(): Promise<void> {
    if (this.libBusy) return refuse();
    if (this.view.lib && !this.view.lib.can_change) {
      refuse();
      this.view.libNote = "This library is fixed by the server and cannot be changed here.";
      this.render();
      return;
    }
    const path = await chooseFolder(this.view.lib?.path);
    if (!path || !this.mounted) return;
    this.libBusy = true;
    this.view.libNote = "Opening the folder…";
    this.render();
    try {
      this.view.lib = await api.setLibrary(path);
      this.view.libNote = null;
      this.onLibraryChanged();
    } catch (e) {
      refuse(); // the server refused the folder (answered after Enter's ping)
      this.view.libNote = `Can't use that folder. ${e instanceof ApiError ? e.message : String(e)}`;
    }
    this.libBusy = false;
    if (this.mounted) {
      this.render();
      this.pollLibrary();
    }
  }

  private async rescan(): Promise<void> {
    // No library open, or a scan already running.
    if (this.view.lib?.status !== "ready" || scanning(this.view.lib)) return refuse();
    try {
      await api.rescan();
      this.view.libNote = null;
    } catch (e) {
      this.view.libNote = `Rescan failed: ${e instanceof ApiError ? e.message : String(e)}`;
    }
    this.pollLibrary();
  }

  private open(link: LinkName): void {
    this.links[link]?.();
  }

  private focus(i: number): void {
    this.index = i;
    this.render();
  }

  private render(): void {
    const s = settings.value;
    this.rows.forEach((row, i) => {
      row.classList.toggle("focused", i === this.index);
      row.querySelector(".value-text")!.textContent = items[i].value(s, this.view);
    });
    const help = items[this.index].help;
    this.help.textContent = typeof help === "string" ? help : help(this.view);
    this.rows[this.index].scrollIntoView({ block: "nearest" });
  }

  handleInput(e: InputEvent): boolean {
    switch (e.action) {
      case "up":
        this.focus((this.index + items.length - 1) % items.length);
        return true;
      case "down":
        this.focus((this.index + 1) % items.length);
        return true;
      case "left":
      case "right":
        change(items[this.index], e.action === "left" ? -1 : 1, e.fine);
        return true;
      case "confirm": {
        const item = items[this.index];
        if (item.link) this.open(item.link);
        else if (item.action) this.run(item.action);
        else change(item, 1, false);
        return true;
      }
      case "back":
      case "menu":
        this.onBack();
        return true;
      default:
        return false;
    }
  }
}
