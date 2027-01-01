/** Settings screen: a vertical list of adjustable items, operated with arrows/Enter/Esc. */
import { api, ApiError, type LibraryInfo } from "../api";
import { shell, type UpdateSupport } from "../bridge";
import type { InputEvent } from "../input";
import { chooseFolder, FOLDER_HINT, scanning, shortPath, songsText } from "../library";
import { AV_OFFSET_LIMIT_MS, QUEUE_COUNTDOWNS_S, QUEUE_SLOTS_LIMIT, settings, UPDATE_MODES, type Settings, type UpdateMode } from "../settings";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import { backButton, key } from "../ui/keys";
import { onOff, showTip, type Tip } from "../ui/tip";
import type { Screen } from "./screen";

/** What a row shows besides the settings: the song library's state. */
interface View {
  lib: LibraryInfo | null;
  /** Outcome of the last library action (shown in the help), or null. */
  libNote: string | null;
  /** Whether this copy of the game can update itself (null: not known, as in a browser). */
  updates: UpdateSupport | null;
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
  help: Tip | ((v: View) => Tip);
  value(s: Settings, v: View): string;
  /** dir = −1/+1; fine = smaller steps. */
  adjust(dir: number, fine: boolean, v: View): void;
}

/** Sub-screens opened from the list. */
export type LinkName = "mics" | "library" | "previewResults" | "previewSounds";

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
  {
    label: "Library overview",
    link: "library",
    help: "Songs guests asked for, and songs that cannot be sung, are there more than once, or miss a picture (Enter). Nothing is changed there.",
    value: () => "Open ›",
    adjust: () => {},
  },
];

const MICS_ITEM: Item = {
  label: "Microphones & players",
  link: "mics",
  help: "Choose which microphones are active, who always sings, and each player's name, gecko, difficulty and latency (Enter).",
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
    help: () => [onOff(settings.value.queueEnabled, "Guests pick songs on their phones (the QR code is under Microphones & players) and the game plays them in order.", "Phones can browse the songs, but not pick any.")],
    value: (s) => (s.queueEnabled ? "On" : "Off"),
    adjust: () => settings.update({ queueEnabled: !settings.value.queueEnabled }),
  },
  {
    label: "Queue auto-advance",
    help: () => [onOff(settings.value.queueAutoAdvance, "After the results the next song in the queue starts after a countdown. Any key cancels it.", "The next song waits until you start it.")],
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
    label: "Songs & votes per guest",
    help: () => [
      "How many songs one guest may have waiting in the queue, and how many votes they have to move other songs up. A vote comes back once its song was sung.",
      [
        { name: "Auto", text: "About 12 songs shared out between the phones that are here, 1 to 5 each.", on: !settings.value.queueSlots },
        { name: `1 to ${QUEUE_SLOTS_LIMIT}`, text: "Always this many for everyone.", on: !!settings.value.queueSlots },
      ],
    ],
    value: (s) => (s.queueSlots ? String(s.queueSlots) : "Auto"),
    adjust: (dir) => settings.update({ queueSlots: Math.max(0, Math.min(QUEUE_SLOTS_LIMIT, settings.value.queueSlots + dir)) }),
  },
];

const cycle = <T,>(list: readonly T[], cur: T, dir: number): T => list[(list.indexOf(cur) + dir + list.length) % list.length];
const EFFECT_LABEL = { off: "Off", subtle: "Subtle", full: "Full" } as const;
const UPDATE_LABEL = { auto: "Automatic", notify: "Only tell me", off: "Off" } as const;
const UPDATE_TEXT: Record<UpdateMode, string> = {
  auto: "A new version is downloaded in the background, never while somebody sings, and installed when you quit the game.",
  notify: "You get a note with a link when there is a new version. Nothing is downloaded.",
  off: "The game does not look for new versions.",
};
/** Why this copy cannot replace itself (shell/src/update-install.ts). */
const NO_SELF_UPDATE: Record<Exclude<UpdateSupport, "self">, string> = {
  package: "This game was installed as a package (.deb), so it cannot update itself: download the new package from the link in the note and install it over this one.",
  folder: "The game may not write to the folder it is in, so it cannot update itself. Move the AppImage to a folder of your own to change that.",
  dev: "This copy runs from the source code: it does not look for new versions.",
};
/** The choices this copy has: without a way to update itself, Automatic is the note with the link. */
const updateModes = (v: View): readonly UpdateMode[] => (v.updates && v.updates !== "self" ? UPDATE_MODES.filter((m) => m !== "auto") : UPDATE_MODES);
const updateMode = (m: UpdateMode, v: View): UpdateMode => (updateModes(v).includes(m) ? m : "notify");
const SOUND_LABEL = { off: "Off", subtle: "Subtle", normal: "Normal" } as const;

/** Look and sound (theme/). */
const LOOK_ITEMS: Item[] = [
  {
    group: "Look & sound",
    label: "Effects",
    help: () => {
      const { effects } = settings.value;
      return [
        "Animations in the menus and while singing, never over the lyrics.",
        [
          { name: "Full", text: "Sparks, fireflies for golden notes, flickering signs, the score counting up.", on: effects === "full" },
          { name: "Subtle", text: "Only a few of them, and calmer.", on: effects === "subtle" },
          { name: "Off", text: "None.", on: effects === "off" },
        ],
      ];
    },
    value: (s) => EFFECT_LABEL[s.effects],
    adjust: (dir) => settings.update({ effects: cycle(["off", "subtle", "full"] as const, settings.value.effects, dir) }),
  },
  {
    label: "Interface sounds",
    help: () => {
      const { uiSounds } = settings.value;
      return [
        "Short sounds for moving, choosing and going back in the menus. Silent while singing (only the song's title sign buzzes on before it starts) and during the latency calibration.",
        [
          { name: "Normal", text: "Every sound.", on: uiSounds === "normal" },
          { name: "Subtle", text: "The same sounds, quieter.", on: uiSounds === "subtle" },
          { name: "Off", text: "No sounds.", on: uiSounds === "off" },
        ],
      ];
    },
    value: (s) => SOUND_LABEL[s.uiSounds],
    adjust: (dir) => settings.update({ uiSounds: cycle(["off", "subtle", "normal"] as const, settings.value.uiSounds, dir) }),
  },
];

/** Previews for trying out the end titles and sounds, and the update check. */
const ADVANCED_ITEMS: Item[] = [
  {
    group: "Advanced",
    label: "Updates",
    help: (v) => {
      const modes = updateModes(v);
      const now = updateMode(settings.value.updates, v);
      return [
        ...(v.updates && v.updates !== "self" ? [NO_SELF_UPDATE[v.updates]] : []),
        modes.map((m) => ({ name: UPDATE_LABEL[m], text: UPDATE_TEXT[m], on: m === now })),
        "Asking GitHub tells it nothing about you, this computer or your songs.",
      ];
    },
    value: (s, v) => UPDATE_LABEL[updateMode(s.updates, v)],
    adjust: (dir, _fine, v) => settings.update({ updates: cycle(updateModes(v), updateMode(settings.value.updates, v), dir) }),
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
      const m = loudnessProgress(v.lib);
      return [
        onOff(settings.value.evenVolume, "Every song plays at about the same loudness, so the volume needs no adjusting between songs.", "Songs play as loud as their files are."),
        "Changes apply from the next song on.",
        ...(m ? [`${m}. Songs not measured yet play at their own volume.`] : []),
      ];
    },
    value: (s) => (s.evenVolume ? "On" : "Off"),
    adjust: () => settings.update({ evenVolume: !settings.value.evenVolume }),
  },
  {
    label: "Pitch dot",
    help: () => [onOff(settings.value.pitchDot, "A small dot on each lane's time line shows the pitch you are singing right now, also before a line starts, so you can find your first note.", "No dot; the notes still fill as you sing them.")],
    value: (s) => (s.pitchDot ? "On" : "Off"),
    adjust: () => settings.update({ pitchDot: !settings.value.pitchDot }),
  },
  {
    label: "Smooth pitch dot",
    help: () => [
      onOff(settings.value.smoothPitchDot, "The dot glides along at your exact pitch. On Easy and Medium a note can count although the dot is beside its tube.", "The dot stays inside the tube for as long as the note counts."),
      "Scoring is the same either way.",
    ],
    value: (s) => (s.smoothPitchDot ? "On" : "Off"),
    adjust: () => settings.update({ smoothPitchDot: !settings.value.smoothPitchDot }),
  },
  {
    label: "Precise difficulty",
    help: () => [
      "How far a sung note may be off and still count.",
      onOff(settings.value.preciseDifficulty, "Each player gets a limit in cents (100 cents are a semitone), set under Microphones & players. Highscores show the limit.", "Each player picks Easy, Medium or Hard."),
    ],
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
function change(item: Item, dir: number, fine: boolean, v: View): void {
  if (item.link || item.action || item.info) return refuse();
  const before = JSON.stringify(settings.value);
  item.adjust(dir, fine, v);
  if (JSON.stringify(settings.value) === before) refuse();
}

export class SettingsScreen implements Screen {
  readonly el: HTMLElement;
  private index = 0;
  private rows: HTMLElement[] = [];
  private help = h("div", "settings-help");
  private unsub: (() => void) | null = null;
  private view: View = { lib: null, libNote: null, updates: null };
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
          h("button", { class: "arrow", tabindex: -1, onclick: () => change(item, -1, false, this.view) }, "‹"),
          h("span", "value-text"),
          h("button", { class: "arrow", tabindex: -1, onclick: () => change(item, 1, false, this.view) }, "›"),
        ),
      ),
    );
    this.el = h(
      "div",
      "screen settings",
      h("header", "screen-head", backButton(), h("h1", {}, "Settings")),
      h("div", "settings-body", h("ul", "settings-list", this.rows), h("aside", "settings-side", this.help)),
      h("p", "key-hint", ...key("↑↓", "Select"), ...key("←→", "Change"), ...key("Esc", "Back", "back")),
    );
  }

  mount(): void {
    this.mounted = true;
    this.unsub = settings.subscribe(() => this.render());
    this.render();
    this.pollLibrary();
    void shell?.updateSupport?.().then((u) => {
      this.view.updates = u;
      if (this.mounted) this.render();
    });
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
    showTip(this.help, typeof help === "function" ? help(this.view) : help);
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
        change(items[this.index], e.action === "left" ? -1 : 1, e.fine, this.view);
        return true;
      case "confirm": {
        const item = items[this.index];
        if (item.link) this.open(item.link);
        else if (item.action) this.run(item.action);
        else change(item, 1, false, this.view);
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
