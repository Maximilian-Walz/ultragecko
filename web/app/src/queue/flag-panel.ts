/**
 * "Something's wrong" with a song: saved at once when the panel opens, then whoever holds the
 * keyboard may say what (a reason, a few typed words) or just go on. Opened from the pause
 * menu and on the results screen; the list is in the library overview.
 */
import { FLAG_NOTE_MAX, FLAG_REASONS, type FlagReason } from "@ultragecko/pitch/queue.ts";
import type { InputEvent } from "../input";
import { addInputLayer, type Screen } from "../screens/screen";
import type { SoundName } from "../theme/sfx";
import { h } from "../ui/dom";
import { key } from "../ui/keys";
import type { QueueClient } from "./client";

/** First: it is chosen when the panel opens, so a second Enter says nothing wrong. */
const CHOICES: readonly { reason: FlagReason | null; label: string }[] = [
  { reason: null, label: "Something else, or not sure" },
  ...FLAG_REASONS.map(([reason, label]) => ({ reason, label })),
];

export class FlagPanel {
  readonly el: HTMLElement;
  sound: SoundName | null | undefined = undefined;
  private index = 0;
  private note = "";
  private busy = false;
  private closed = false;
  private readonly head = h("h2", "pause-title", "Flagged");
  private readonly about = h("p", { class: "pause-song flag-about", role: "status" });
  private readonly noteEl = h("p", "flag-note");

  constructor(
    private readonly client: QueueClient,
    private readonly song: { id: string; line: string; atMs: number | null },
    private readonly onClose: () => void,
  ) {
    this.about.textContent = "Saved for later. If you like, say what is wrong:";
    this.el = h(
      "div",
      "pause-menu flag-panel",
      h(
        "div",
        "pause-panel",
        this.head,
        h("p", "pause-time flag-song", song.line),
        this.about,
        h(
          "ul",
          "menu-list",
          CHOICES.map((c, i) => h("li", { class: "menu-item", onclick: () => this.pick(i) }, c.label)),
        ),
        this.noteEl,
        h("p", "key-hint", ...key("↑↓", "Choose"), ...key("A–Z", "Write a note"), ...key("Enter", "Save", "confirm"), ...key("Esc", "Close", "back")),
      ),
    );
    this.render();
    void this.send(null, "");
  }

  private async send(reason: FlagReason | null, note: string): Promise<boolean> {
    try {
      await this.client.flag(this.song.id, reason, note, this.song.atMs);
      return true;
    } catch (e) {
      this.head.textContent = "Not saved";
      this.about.textContent = `That did not work: ${e instanceof Error ? e.message : String(e)}`;
      return false;
    }
  }

  private pick(i: number): void {
    this.index = i;
    this.render();
    void this.save();
  }

  private async save(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const ok = await this.send(CHOICES[this.index].reason, this.note);
    this.busy = false;
    if (ok) this.close();
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.el.remove();
    this.onClose();
  }

  private render(): void {
    this.el.querySelectorAll(".menu-item").forEach((el, i) => el.classList.toggle("focused", i === this.index));
    this.noteEl.classList.toggle("empty", !this.note);
    this.noteEl.textContent = this.note || "Type to add a note";
  }

  /** Takes every key while it is open. */
  handleInput(e: InputEvent): boolean {
    this.sound = undefined;
    const n = CHOICES.length;
    if (e.text !== undefined) this.note = (this.note + e.text).trimStart().slice(0, FLAG_NOTE_MAX);
    else if (e.action === "backspace") this.note = this.note.slice(0, -1);
    else if (e.action === "up") this.index = (this.index + n - 1) % n;
    else if (e.action === "down") this.index = (this.index + 1) % n;
    else if (e.action === "confirm") {
      // The Enter that opened the panel may still be held.
      if (e.repeat) this.sound = null;
      else void this.save();
    } else if (e.action === "back" || e.action === "menu") {
      this.sound = "back";
      this.close();
    } else this.sound = null;
    this.render();
    return true;
  }
}

/** Ctrl+E on a results screen, and the hint for it; `onOpen` runs as the panel opens. */
export function attachFlagging(screen: Screen, client: QueueClient, song: { id: string; line: string }, onOpen: () => void): void {
  let panel: FlagPanel | null = null;
  let last: FlagPanel | null = null;
  const hint = h("span", "flag-key", ...key("Ctrl E", "Something's wrong", "flag"));
  screen.el.querySelector(".results-keys")?.append(hint);
  addInputLayer(screen, {
    handleInput: (e) => {
      last = panel;
      if (panel) return panel.handleInput(e);
      if (e.action !== "flag") return false;
      onOpen();
      panel = new FlagPanel(client, { ...song, atMs: null }, () => {
        panel = null;
        hint.replaceChildren("✓ Flagged");
      });
      screen.el.append(panel.el);
      return true;
    },
    inputSound: () => last?.sound,
  });
}
