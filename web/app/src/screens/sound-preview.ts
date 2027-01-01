/**
 * Settings → Preview sounds: every interface sound by name, played with Enter (or a
 * click), including the results count-up and its closing chord for each end title.
 * ←/→ change the "Interface sounds" level right here (Off plays nothing).
 */
import type { InputEvent } from "../input";
import { settings } from "../settings";
import { END_TITLES, HIBERNATING } from "../theme/ranks";
import { sfx } from "../theme/sfx";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import { backButton, key } from "../ui/keys";
import type { Screen } from "./screen";

const LEVELS = ["off", "subtle", "normal"] as const;
const LEVEL_LABEL = { off: "Off", subtle: "Subtle", normal: "Normal" } as const;
const COUNT_S = 1.8;

interface Entry {
  label: string;
  note: string;
  play(): void;
}

export class SoundPreviewScreen implements Screen {
  readonly el: HTMLElement;
  /** The screen plays its own sounds; main.ts adds no interface sound for its keys. */
  readonly quietInput = true;
  private index = 0;
  private rows: HTMLElement[];
  private level = h("span", "value-text");
  private levelNote = h("p", "sounds-off");
  private stop: (() => void) | null = null;
  private timer = 0;
  private unsub: (() => void) | null = null;
  private readonly entries: Entry[];

  constructor(private readonly onBack: () => void) {
    const ending = (rank: number, title: string): Entry => ({
      label: `Results: ${title}`,
      note: rank === 0 ? "switched-off sign" : "count-up, then the closing chord",
      play: () => {
        if (rank === 0) return sfx.resolve(0);
        this.stop = sfx.startCountUp(COUNT_S, rank);
        this.timer = window.setTimeout(() => {
          this.stop?.();
          sfx.resolve(rank);
        }, COUNT_S * 1000);
      },
    });
    this.entries = [
      { label: "Move", note: "cursor tick", play: () => sfx.play("move") },
      {
        label: "Move, key held",
        note: "the softer purr while a key repeats",
        play: () => {
          for (let i = 0; i < 8; i++) window.setTimeout(() => sfx.play("move", true), i * 80);
        },
      },
      { label: "Confirm", note: "glass ping", play: () => sfx.play("confirm") },
      { label: "Back", note: "softer, lower ping", play: () => sfx.play("back") },
      { label: "Can't do that", note: "muted low double tap: a refused key or click", play: () => sfx.play("deny") },
      { label: "Random song", note: "rising ticks over a buzz", play: () => sfx.play("random") },
      { label: "Connect", note: "a mic or phone appears", play: () => sfx.play("connect") },
      { label: "New highscore", note: "spark", play: () => sfx.play("spark") },
      ending(0, HIBERNATING),
      ...END_TITLES.map((t, i) => ending(i + 1, t.title)),
    ];
    this.rows = this.entries.map((e, i) =>
      h(
        "li",
        { class: "settings-row sound-row", onclick: () => this.select(i, true) },
        h("span", "settings-label", e.label),
        h("span", "sound-note", e.note),
      ),
    );
    this.el = h(
      "div",
      "screen settings sounds",
      h("header", "screen-head", backButton(), h("h1", {}, "Preview sounds")),
      h(
        "div",
        "settings-body",
        h("ul", "settings-list", this.rows),
        h(
          "aside",
          "settings-side",
          h(
            "div",
            "sounds-level",
            h("span", "settings-label", "Interface sounds"),
            h(
              "span",
              "settings-value",
              h("button", { class: "arrow", tabindex: -1, onclick: () => this.setLevel(-1) }, "‹"),
              this.level,
              h("button", { class: "arrow", tabindex: -1, onclick: () => this.setLevel(1) }, "›"),
            ),
          ),
          this.levelNote,
          h("p", "settings-help", "Always silent while singing and during the latency calibration."),
        ),
      ),
      h("p", "key-hint", ...key("↑↓", "Select"), ...key("Enter", "Play", "confirm"), ...key("←→", "Sound level"), ...key("Esc", "Back", "back")),
    );
  }

  mount(): void {
    this.unsub = settings.subscribe(() => this.render());
    this.render();
  }

  unmount(): void {
    this.unsub?.();
    this.halt();
    void settings.flush();
  }

  private halt(): void {
    clearTimeout(this.timer);
    this.stop?.();
    this.stop = null;
  }

  private setLevel(dir: number): void {
    const i = LEVELS.indexOf(settings.value.uiSounds);
    const next = LEVELS[Math.max(0, Math.min(LEVELS.length - 1, i + dir))];
    if (next === settings.value.uiSounds) return refuse(); // already Off / Normal
    settings.update({ uiSounds: next });
    sfx.play("move");
  }

  private select(i: number, play: boolean): void {
    this.index = Math.max(0, Math.min(this.entries.length - 1, i));
    this.render();
    if (play) {
      this.halt();
      this.entries[this.index].play();
    } else sfx.play("move");
  }

  private render(): void {
    this.rows.forEach((r, i) => r.classList.toggle("focused", i === this.index));
    this.rows[this.index].scrollIntoView({ block: "nearest" });
    this.level.textContent = LEVEL_LABEL[settings.value.uiSounds];
    this.levelNote.textContent = settings.value.uiSounds === "off" ? "Interface sounds are off: nothing plays. → turns them on." : "";
  }

  handleInput(e: InputEvent): boolean {
    switch (e.action) {
      case "up":
      case "down":
        this.select(this.index + (e.action === "up" ? -1 : 1), false);
        return true;
      case "home":
        this.select(0, false);
        return true;
      case "end":
        this.select(this.entries.length - 1, false);
        return true;
      case "left":
      case "right":
        this.setLevel(e.action === "left" ? -1 : 1);
        return true;
      case "confirm":
        this.select(this.index, true);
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
