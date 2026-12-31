/**
 * One gecko in every pose, with its colour, pattern, pattern colour and crest; Shuffle (or
 * Ctrl+R) gives any look. The big gecko sings along: it swaps listening, singing and streak in
 * place as on the sing screen, or holds one pose.
 *
 * Opened from a player in the mic setup it is that player's gecko, saved as it changes.
 * Settings → Preview geckos only tries looks out: a typed name shows the gecko it gets, and
 * nothing is saved.
 */
import { avatarFromName, COLORS, contrast, MIN_CONTRAST, PATTERN_COLORS, PATTERNS, randomAvatar } from "@ultragecko/pitch/gecko/avatar.ts";
import { geckoSprite } from "@ultragecko/pitch/gecko/picture.ts";
import { GECKO_COLORS, GECKO_POSES as POSES, type GeckoAvatar, type GeckoPose } from "@ultragecko/pitch/gecko/svg.ts";
import type { InputEvent } from "../input";
import { mics } from "../mics/manager";
import { NAME_MAX } from "../settings";
import type { SoundName } from "../theme/sfx";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import type { Screen } from "./screen";

/** A made-up line of a song, repeated: pose and how long it holds. */
const SONG: readonly [GeckoPose, number][] = [
  ["listening", 1100],
  ["singing", 420],
  ["listening", 160],
  ["singing", 650],
  ["listening", 220],
  ["singing", 300],
  ["listening", 140],
  ["singing", 1200],
  ["listening", 500],
  ["singing", 700],
  ["streak", 2200],
  ["singing", 600],
];

/** What the big gecko does: sing along, or hold a pose. */
type Stage = "sing" | GeckoPose;
const STAGES: readonly Stage[] = ["sing", ...POSES];

const capital = (s: string) => s[0].toUpperCase() + s.slice(1);
const cycle = <T,>(list: readonly T[], cur: T, dir: number): T => list[(list.indexOf(cur) + dir + list.length) % list.length];
const stageLabel = (s: Stage) => (s === "sing" ? "Sings along" : capital(s));

interface Swatch {
  name: string;
  hex: string;
  on(): boolean;
  set(): void;
}

interface Row {
  label: string;
  help: string | (() => string);
  value(): string;
  /** ←/→; a row without it has nothing to change. */
  adjust?(dir: number): void;
  /** Enter (or a click) runs this. */
  action?(): void;
  /** Colours to click, under the row's value. */
  swatches?: Swatch[];
}

/** The player whose gecko it is. */
export interface GeckoOwner {
  name: string;
  /** null: the one the name gets. */
  gecko: GeckoAvatar | null;
  save(gecko: GeckoAvatar | null): void;
}

export class GeckoScreen implements Screen {
  readonly el: HTMLElement;
  private name: string;
  private avatar: GeckoAvatar;
  private stage: Stage = "sing";
  private index = 0;
  private readonly rows: Row[];
  private readonly rowEls: HTMLElement[];
  private readonly help = h("p", "settings-help");
  private readonly stageCanvas = h("canvas", "gecko-stage-art");
  private readonly tiles = new Map<GeckoPose, { el: HTMLElement; canvas: HTMLCanvasElement }>();
  private readonly sprites = new Map<GeckoPose, HTMLCanvasElement>();
  /** The pose on the big canvas right now. */
  private shown: GeckoPose = "listening";
  private step = 0;
  private timer = 0;
  private mounted = false;
  private drawing = false;
  /** The look changed since the drawing started. */
  private stale = false;

  constructor(
    private readonly onBack: () => void,
    private readonly owner?: GeckoOwner,
  ) {
    this.name = owner?.name ?? (mics().players()[0]?.name ?? "Player 1").slice(0, NAME_MAX);
    this.avatar = owner?.gecko ?? avatarFromName(this.name);
    const nameRow: Row = {
      label: "Name",
      help: "Type a name to see the gecko it gets (Backspace deletes). The same name always gets the same gecko.",
      value: () => this.name,
    };
    const resetRow: Row = {
      label: "From the name",
      help: "Back to the gecko the name gets. It then changes with the name until you choose one here again.",
      value: () => (this.owner?.gecko ? "Use it ›" : "In use"),
      action: () => this.reset(),
    };
    this.rows = [
      ...(owner ? [] : [nameRow]),
      {
        label: "Colour",
        help: "The gecko's skin and its neon outline.",
        value: () => capital(this.avatar.color),
        adjust: (dir) => this.change({ color: cycle(COLORS, this.avatar.color, dir) }),
        swatches: COLORS.map((color) => ({
          name: capital(color),
          hex: GECKO_COLORS[color].line,
          on: () => this.avatar.color === color,
          set: () => this.change({ color }),
        })),
      },
      {
        label: "Pattern",
        help: "The markings on the skin.",
        value: () => capital(this.avatar.pattern),
        adjust: (dir) => this.change({ pattern: cycle(PATTERNS, this.avatar.pattern, dir) }),
      },
      {
        label: "Pattern colour",
        help: () =>
          contrast(this.avatar.color, this.avatar.patternColor) < MIN_CONTRAST
            ? "The colour of the markings. This one hardly shows on this gecko: names and Shuffle never pick it."
            : "The colour of the markings. Names and Shuffle only pick ones that show well on the gecko.",
        value: () => PATTERN_COLORS[this.patternColorIndex()].name,
        adjust: (dir) => this.change({ patternColor: cycle(PATTERN_COLORS, PATTERN_COLORS[this.patternColorIndex()], dir).hex }),
        swatches: PATTERN_COLORS.map(({ name, hex }) => ({
          name,
          hex,
          on: () => this.avatar.patternColor === hex,
          set: () => this.change({ patternColor: hex }),
        })),
      },
      {
        label: "Crest",
        help: "A row of spikes along the head and back.",
        value: () => (this.avatar.crest ? "On" : "Off"),
        adjust: () => this.change({ crest: !this.avatar.crest }),
      },
      {
        label: "Big gecko",
        help: "Sings along: listening, singing and streak swap in place, as on the sing screen. Or hold one pose to look at it closely.",
        value: () => stageLabel(this.stage),
        adjust: (dir) => this.setStage(cycle(STAGES, this.stage, dir)),
      },
      {
        label: "Shuffle",
        help: "Any gecko, whatever the name (Ctrl+R on every row).",
        value: () => "Surprise me ›",
        action: () => this.shuffle(),
      },
      ...(owner ? [resetRow] : []),
    ];
    this.rowEls = this.rows.map((row, i) => this.rowEl(row, i));
    for (const pose of POSES) {
      const canvas = h("canvas");
      const el = h("button", { class: "gecko-pose", tabindex: -1, "data-sfx": "move", onclick: () => this.setStage(pose) }, canvas, h("span", {}, capital(pose)));
      this.tiles.set(pose, { el, canvas });
    }
    this.el = h(
      "div",
      "screen settings geckos",
      h("header", "screen-head", h("h1", {}, owner ? `${owner.name}’s gecko` : "Preview geckos")),
      h(
        "div",
        "settings-body",
        h("div", "gecko-controls", h("ul", "settings-list", this.rowEls), this.help),
        h("div", "gecko-stage", this.stageCanvas),
        h("div", "gecko-poses", [...this.tiles.values()].map((t) => t.el)),
      ),
      h(
        "p",
        "key-hint",
        h("kbd", {}, "↑↓"),
        " Select  ",
        h("kbd", {}, "←→"),
        " Change  ",
        ...(owner ? [] : [h("kbd", {}, "A–Z"), " Type the name  "]),
        h("kbd", {}, "Ctrl R"),
        " Shuffle  ",
        h("kbd", {}, "Esc"),
        " Back",
      ),
    );
  }

  private rowEl(row: Row, i: number): HTMLElement {
    const arrow = (dir: number, label: string) =>
      h("button", { class: "arrow", tabindex: -1, onclick: () => row.adjust?.(dir) }, label);
    return h(
      "li",
      {
        class: `settings-row${row.label === "Name" ? " gecko-name" : ""}${row.adjust ? "" : " fixed"}${row.swatches ? " with-swatches" : ""}`,
        "data-sfx": rowSound(row) ?? "move",
        onclick: () => {
          this.focus(i);
          row.action?.();
        },
      },
      h("span", "settings-label", row.label),
      h("span", "settings-value", row.adjust && arrow(-1, "‹"), h("span", "value-text"), row.adjust && arrow(1, "›")),
      row.swatches &&
        h(
          "span",
          "swatches",
          row.swatches.map((s) => h("button", { class: "swatch", tabindex: -1, title: s.name, "data-sfx": "move", style: `--swatch: ${s.hex}`, onclick: () => s.set() })),
        ),
    );
  }

  mount(): void {
    this.mounted = true;
    this.render();
    void this.draw();
    this.play();
  }

  unmount(): void {
    this.mounted = false;
    clearTimeout(this.timer);
  }

  private patternColorIndex(): number {
    return PATTERN_COLORS.findIndex((p) => p.hex === this.avatar.patternColor);
  }

  private change(to: Partial<GeckoAvatar>): void {
    this.avatar = { ...this.avatar, ...to };
    if (this.owner) this.owner.save((this.owner.gecko = this.avatar));
    this.render();
    void this.draw();
  }

  private setName(name: string): void {
    if (name === this.name) return refuse(); // nothing to delete, or full
    this.name = name;
    this.change(avatarFromName(name));
  }

  private shuffle(): void {
    this.change(randomAvatar());
  }

  private reset(): void {
    if (!this.owner?.gecko) return refuse();
    this.owner.save((this.owner.gecko = null));
    this.avatar = avatarFromName(this.name);
    this.render();
    void this.draw();
  }

  private setStage(stage: Stage): void {
    this.stage = stage;
    this.step = 0;
    this.render();
    this.play();
  }

  private focus(i: number): void {
    this.index = i;
    this.render();
  }

  /** Shows the big gecko's pose and, while it sings along, the ones after it. */
  private play(): void {
    clearTimeout(this.timer);
    if (this.stage !== "sing") return this.showPose(this.stage);
    const [pose, ms] = SONG[this.step];
    this.showPose(pose);
    this.step = (this.step + 1) % SONG.length;
    this.timer = window.setTimeout(() => this.play(), ms);
  }

  private showPose(pose: GeckoPose): void {
    this.shown = pose;
    for (const [p, t] of this.tiles) t.el.classList.toggle("on", p === pose);
    const sprite = this.sprites.get(pose);
    if (sprite) paint(this.stageCanvas, sprite);
  }

  /** Draws every pose in the current look; a look changed meanwhile starts over. */
  private async draw(): Promise<void> {
    this.stale = true;
    if (this.drawing) return;
    this.drawing = true;
    // The art fits the big gecko at 1080p; larger screens get more pixels.
    const scale = Math.max(1, (window.innerHeight * window.devicePixelRatio) / 1080);
    try {
      while (this.stale && this.mounted) {
        this.stale = false;
        // The pose on the big canvas first: it answers a key at once.
        for (const pose of [this.shown, ...POSES.filter((p) => p !== this.shown)]) {
          const sprite = await geckoSprite(pose, this.avatar, scale);
          if (!this.mounted) return;
          this.sprites.set(pose, sprite);
          paint(this.tiles.get(pose)!.canvas, sprite);
          if (pose === this.shown) paint(this.stageCanvas, sprite);
          if (this.stale) break;
        }
      }
    } catch (e) {
      console.error("gecko preview", e);
    } finally {
      this.drawing = false;
    }
  }

  private render(): void {
    this.rowEls.forEach((el, i) => {
      const row = this.rows[i];
      el.classList.toggle("focused", i === this.index);
      el.querySelector(".value-text")!.textContent = row.value();
      el.querySelectorAll(".swatch").forEach((s, k) => s.classList.toggle("on", row.swatches![k].on()));
    });
    const help = this.rows[this.index].help;
    this.help.textContent = typeof help === "string" ? help : help();
    this.rowEls[this.index].scrollIntoView({ block: "nearest" });
  }

  /** Enter on a row sounds like the click on it. */
  inputSound(e: InputEvent): SoundName | undefined {
    return e.action === "confirm" ? rowSound(this.rows[this.index]) : undefined;
  }

  handleInput(e: InputEvent): boolean {
    const row = this.rows[this.index];
    if (row.label === "Name" && (e.text !== undefined || e.action === "backspace")) {
      this.setName(e.text !== undefined ? (this.name + e.text).slice(0, NAME_MAX) : this.name.slice(0, -1));
      return true;
    }
    switch (e.action) {
      case "up":
        this.focus((this.index + this.rows.length - 1) % this.rows.length);
        return true;
      case "down":
        this.focus((this.index + 1) % this.rows.length);
        return true;
      case "left":
      case "right":
        if (row.adjust) row.adjust(e.action === "left" ? -1 : 1);
        else refuse();
        return true;
      case "confirm":
        if (row.action) row.action();
        else if (row.adjust) row.adjust(1);
        // Enter on the name finishes it: on to the colour.
        else this.focus(this.index + 1);
        return true;
      case "random":
        this.shuffle();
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

function rowSound(row: Row): SoundName | undefined {
  return row.label === "Shuffle" ? "random" : row.action ? "confirm" : undefined;
}

function paint(canvas: HTMLCanvasElement, sprite: HTMLCanvasElement): void {
  // Setting the size also clears the canvas.
  canvas.width = sprite.width;
  canvas.height = sprite.height;
  canvas.getContext("2d")!.drawImage(sprite, 0, 0);
}
