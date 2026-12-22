/**
 * Results screen hand-off: "Next: <song> (added by <name>)" with an auto-advance countdown
 * that any key cancels. Attached to a results screen from outside (an input layer, see
 * screens/screen.ts), so the results screen itself knows nothing about the queue.
 */
import { artistOf, shownTitle, type QueueEntry } from "@ultragecko/pitch/queue.ts";
import type { InputEvent } from "../input";
import { addInputLayer, type Screen } from "../screens/screen";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import type { QueueClient } from "./client";
import { KEYS } from "./keys";

export const COUNTDOWN_S = 10;

export class Handoff {
  /** A click on it cancels the countdown; on "Sing it now" it starts the song. */
  readonly el = h("div", { class: "queue-handoff", "data-sfx": "back" });
  private remaining: number;
  private timer = 0;
  private counting: boolean;
  private unsub: () => void;
  private next: QueueEntry | null = null;

  constructor(
    private readonly client: QueueClient,
    autoAdvance: boolean,
    private readonly start: (e: QueueEntry) => void,
  ) {
    this.counting = autoAdvance;
    this.remaining = COUNTDOWN_S;
    // Clicks here must not reach the results screen (a click there continues to song select).
    this.el.addEventListener("click", (e) => {
      e.stopPropagation();
      if ((e.target as HTMLElement).closest(".handoff-go")) this.go();
      else this.cancel();
    });
    this.unsub = client.subscribe(() => this.render());
    if (this.counting) {
      this.timer = window.setInterval(() => {
        if (!this.counting) return;
        this.remaining -= 1;
        if (this.remaining <= 0) this.go();
        else this.render();
      }, 1000);
    }
  }

  /** Shows the hand-off on `screen`: it sees input first and stops when the screen goes. */
  attach(screen: Screen): void {
    const host = screen.el.querySelector(".key-hint");
    if (host) host.before(this.el);
    else screen.el.append(this.el);
    addInputLayer(screen, {
      handleInput: (e) => this.handleInput(e),
      // Any key stopping the countdown sounds like going back (Ctrl+N: confirm, as usual).
      inputSound: (e) => (e.action === "queueNext" ? undefined : "back"),
      unmounted: () => this.dispose(),
    });
  }

  get active(): boolean {
    return this.counting;
  }

  private render(): void {
    this.next = this.client.next();
    const e = this.next;
    if (!e) {
      this.counting = false;
      this.el.hidden = true;
      return;
    }
    this.el.hidden = false;
    this.el.classList.toggle("counting", this.counting);
    this.el.replaceChildren(
      h("p", "handoff-label", "Next in the queue"),
      h(
        "p",
        "handoff-song",
        h("b", {}, shownTitle(e.song)),
        ` · ${artistOf(e.song)}`,
        h("span", "handoff-by", e.by_host ? "" : ` (added by ${e.added_by})`),
      ),
      this.counting
        ? h(
            "div",
            "handoff-count",
            h("span", "handoff-ring", String(this.remaining)),
            h("span", {}, `Starting in ${this.remaining} s · any key cancels`),
          )
        : h("p", "handoff-keys", h("button", { class: "handoff-go", tabindex: -1 }, h("kbd", {}, KEYS.next), " Sing it now")),
    );
  }

  private go(): void {
    const e = this.next;
    this.dispose();
    if (e) this.start(e);
  }

  private cancel(): void {
    if (!this.counting) return;
    this.counting = false;
    window.clearInterval(this.timer);
    this.render();
  }

  handleInput(e: InputEvent): boolean {
    if (e.action === "queueNext" && this.next) {
      this.go();
      return true;
    }
    if (this.counting) {
      this.cancel();
      return true;
    }
    if (e.action === "queueNext") {
      refuse(); // nothing queued
      return true;
    }
    return false;
  }

  dispose(): void {
    this.counting = false;
    window.clearInterval(this.timer);
    this.unsub();
  }
}
