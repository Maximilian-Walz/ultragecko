/**
 * Results screen hand-off: "Next: <song> (added by <name>)" with an auto-advance countdown
 * that any key cancels. Players can already join that song: with their number key or a click
 * (which do not cancel) or on their phone; the overlay before the song (join-panel.ts) opens
 * with them. Attached to a results screen from outside (an input layer, see
 * screens/screen.ts), so the results screen itself knows nothing about the queue.
 */
import { artistOf, shownTitle, type QueueEntry } from "@ultragecko/pitch/queue.ts";
import type { InputEvent } from "../input";
import { addInputLayer, type Screen } from "../screens/screen";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import type { QueueClient } from "./client";
import type { SoundName } from "../theme/sfx";
import { mics } from "../mics/manager";
import { settings } from "../settings";
import { knownSingers } from "../sing/singers";
import { isJoinKey, JoinSession, placesRow, playerOfKey, type JoinPlayer } from "./join-session";
import { KEYS } from "./keys";

/** The scores count up first: the countdown starts ticking this long after the results appear. */
const SCORES_MS = 3000;

export class Handoff {
  /** A click on it cancels the countdown; on "Sing it now" it starts the song. */
  readonly el = h("div", { class: "queue-handoff", "data-sfx": "back" });
  private remaining: number;
  private timer = 0;
  private counting: boolean;
  private unsub: () => void;
  private next: QueueEntry | null = null;
  /** Joining the next song; null: nobody is asked (sing/singers.ts). */
  private session: JoinSession | null = null;
  private sessionEntry: number | null = null;
  private sound: SoundName | null | undefined = undefined;

  constructor(
    private readonly client: QueueClient,
    autoAdvance: boolean,
    private readonly start: (e: QueueEntry, auto: boolean) => void,
  ) {
    this.counting = autoAdvance;
    this.remaining = settings.value.queueCountdownS;
    // Clicks here must not reach the results screen (a click there continues to song select).
    this.el.addEventListener("click", (e) => {
      e.stopPropagation();
      const t = e.target as HTMLElement;
      const key = t.closest<HTMLElement>(".join-chip")?.dataset.key;
      if (t.closest(".handoff-go")) this.go(false);
      else if (key) this.toggle(this.session?.players().find((p) => p.key === key));
      else this.cancel();
    });
    const unsubs = [client.subscribe(() => this.render()), mics().onChange(() => this.render())];
    this.unsub = () => unsubs.forEach((fn) => fn());
    if (this.counting) {
      const shown = performance.now();
      this.timer = window.setInterval(() => {
        if (!this.counting || performance.now() - shown < SCORES_MS) return;
        this.remaining -= 1;
        if (this.remaining <= 0) this.go(true);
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
      inputSound: () => this.sound,
      unmounted: () => this.dispose(),
    });
  }

  get active(): boolean {
    return this.counting;
  }

  private render(): void {
    this.next = this.client.next();
    const e = this.next;
    this.followNext();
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
      ...(this.session ? this.joinRows(this.session) : []),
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

  /** Lets players join the song that is next now; whoever joined another one is out. */
  private followNext(): void {
    const id = this.next && !knownSingers(mics()) ? this.next.id : null;
    if (id === this.sessionEntry) return;
    this.session?.dispose(id === null);
    this.sessionEntry = id;
    this.session = null;
    if (id !== null) this.session = new JoinSession(this.client, mics(), this.next!.song.id, id, () => this.render());
  }

  private joinRows(session: JoinSession): HTMLElement[] {
    return [
      placesRow(session.lineup, session.players()),
      h(
        "div",
        "join-chips",
        h("span", {}, "Join:"),
        session
          .players()
          .filter((p) => (p.place === null || p.waiting) && p.connected)
          .map((p) =>
            h(
              "button",
              { class: "join-chip", tabindex: -1, "data-key": p.key, "data-sfx": "confirm" },
              p.number <= 9 ? h("kbd", {}, String(p.number)) : null,
              ` ${p.name}${p.waiting ? " · ready?" : ""}`,
            ),
          ),
      ),
    ];
  }

  private toggle(p: JoinPlayer | undefined): SoundName | null {
    const did = this.session?.toggle(p);
    if (!did) refuse();
    return did === "joined" ? "confirm" : did === "left" ? "back" : null;
  }

  private go(auto: boolean): void {
    const e = this.next;
    // Who joined stays in: the song's own screen takes the line-up over.
    this.session?.dispose(false);
    this.session = null;
    this.dispose();
    if (e) this.start(e, auto);
  }

  private cancel(): void {
    if (!this.counting) return;
    this.counting = false;
    window.clearInterval(this.timer);
    this.render();
  }

  handleInput(e: InputEvent): boolean {
    this.sound = undefined;
    if (e.action === "queueNext" && this.next) {
      this.go(false);
      return true;
    }
    if (this.session && isJoinKey(e.text)) {
      if (!e.repeat) this.sound = this.toggle(playerOfKey(this.session.players(), e.text));
      return true;
    }
    if (this.counting) {
      this.sound = "back"; // any key stopping the countdown sounds like going back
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
    this.session?.dispose(true);
    this.session = null;
  }
}
