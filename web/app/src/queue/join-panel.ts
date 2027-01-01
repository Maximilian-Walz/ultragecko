/**
 * "Who's singing?": the overlay on the sing screen before a song (styled like the duet's
 * part selection), while the song loads behind it. Players join on their phone or here with
 * their number, ↑/↓ and Space, or the mouse.
 *
 * Enter or the button starts the song once somebody joined. The countdown (countdown.ts)
 * starts it by itself; any other key or click stops the countdown for good, joining and
 * leaving do not.
 */
import { geckoColor, geckoName } from "@ultragecko/pitch/gecko/avatar.ts";
import { artistOf, shownTitle } from "@ultragecko/pitch/queue.ts";
import type { InputEvent } from "../input";
import type { MicManager } from "../mics/manager";
import type { SingerPrompt } from "../screens/sing";
import type { Singer } from "../sing/players";
import type { SoundName } from "../theme/sfx";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import { key } from "../ui/keys";
import type { QueueClient } from "./client";
import { JoinCountdown } from "./countdown";
import { isJoinKey, JoinSession, placesRow, playerOfKey, type JoinPlayer } from "./join-session";

export class JoinPanel implements SingerPrompt {
  readonly el = h("div", "pause-menu join");
  readonly singers: Promise<Singer[]>;
  sound: SoundName | null | undefined = undefined;
  private resolve!: (s: Singer[]) => void;
  private readonly session: JoinSession;
  private readonly countdown: JoinCountdown;
  private readonly timer: number;
  private focusKey: string | null = null;
  private disposed = false;

  constructor(client: QueueClient, mics: MicManager, songId: string, entryId: number | undefined, auto: boolean) {
    this.singers = new Promise((resolve) => (this.resolve = resolve));
    this.countdown = new JoinCountdown(auto);
    this.session = new JoinSession(client, mics, songId, entryId, () => this.update());
    this.timer = window.setInterval(() => {
      if (this.countdown.tick()) void this.start();
      else if (this.countdown.remaining !== null) this.render();
    }, 1000);
    this.el.addEventListener("click", (e) => this.click(e));
    this.update();
  }

  private update(): void {
    if (this.disposed) return;
    this.countdown.update(this.session.ready(), !!this.session.lineup?.full);
    this.render();
  }

  private render(): void {
    const l = this.session.lineup;
    const players = this.session.players();
    if (!players.some((p) => p.key === this.focusKey)) this.focusKey = players[0]?.key ?? null;
    const n = this.session.singers().length;
    const left = this.countdown.remaining;
    const free = l ? l.places.some((p) => !p) : true;
    const list = h(
      "ul",
      "menu-list join-list",
      players.map((p) => this.row(p, free)),
    );
    const scroll = this.el.querySelector(".join-list")?.scrollTop ?? 0;
    // A click beside the controls stops the countdown.
    if (left !== null) this.el.dataset.sfx = "back";
    else delete this.el.dataset.sfx;
    this.el.replaceChildren(
      h(
        "div",
        "parts-panel join-panel",
        h("p", "pause-label", l ? `${shownTitle(l.song)} · ${artistOf(l.song)}` : "\u00a0"),
        h("p", "parts-title", "Who's singing?"),
        placesRow(l, players),
        list,
        h(
          "div",
          "join-foot",
          h(
            "button",
            { class: `join-start go-btn${n ? "" : " disabled"}`, tabindex: -1 },
            h("kbd", {}, "Enter"),
            " Start song",
          ),
          h("p", "join-status", left !== null ? `Starting in ${left} s · any key cancels` : n ? "" : "Join on your phone or here"),
        ),
        h(
          "p",
          "key-hint",
          h("kbd", {}, "1–9"),
          " or ",
          h("kbd", {}, "↑↓"),
          " ",
          h("kbd", {}, "Space"),
          " Join / leave  ",
          ...key("Esc", left !== null ? "Stop the countdown" : "Back", "back"),
        ),
      ),
    );
    list.scrollTop = scroll;
    list.querySelector(".focused")?.scrollIntoView({ block: "nearest" });
  }

  private row(p: JoinPlayer, free: boolean): HTMLElement {
    const joined = p.place !== null;
    const voice = p.part === null ? undefined : this.session.lineup?.voices[p.part];
    const state = p.waiting ? "Queued this song · ready?" : joined ? [`The ${geckoName(p.gecko)}`, voice].filter(Boolean).join(" · ") : !p.connected ? "Not connected" : free ? "Join" : "All places taken";
    return h(
      "li",
      {
        class: `menu-item join-row${p.key === this.focusKey ? " focused" : ""}${joined ? " in" : ""}${p.waiting ? " waiting" : ""}${p.connected ? "" : " offline"}`,
        style: joined ? `--player:${geckoColor(p.gecko)}` : undefined,
        "data-key": p.key,
        "data-sfx": joined && !p.waiting ? "back" : "confirm",
      },
      p.number <= 9 ? h("kbd", {}, String(p.number)) : h("span"),
      h("span", "join-name", p.name),
      h("span", "join-state", state),
    );
  }

  private toggle(p: JoinPlayer | undefined): SoundName | null {
    const did = this.session.toggle(p);
    if (!did) refuse();
    if (p) this.focusKey = p.key;
    this.render();
    return did === "joined" ? "confirm" : did === "left" ? "back" : null;
  }

  private click(e: MouseEvent): void {
    const t = e.target as HTMLElement;
    const key = t.closest<HTMLElement>(".join-row")?.dataset.key;
    if (key) this.toggle(this.session.players().find((p) => p.key === key));
    else if (t.closest(".join-start")) void this.start();
    else if (this.countdown.cancel()) this.render();
  }

  /** Starts with everyone who joined; refused while nobody has. */
  private async start(): Promise<void> {
    // Joined and pressed Enter at once: the server's answer is still on its way.
    if (this.session.busy) await this.session.settled();
    if (this.disposed) return;
    const singers = this.session.singers();
    if (!singers.length) {
      refuse();
      return;
    }
    // The song starting closes the line-up (index.ts queueSongStarted).
    this.stop(false);
    this.resolve(singers);
  }

  handleInput(e: InputEvent): boolean {
    this.sound = undefined;
    if (isJoinKey(e.text) || e.text === " ") {
      if (e.repeat) return true;
      const players = this.session.players();
      this.sound = this.toggle(e.text === " " ? players.find((p) => p.key === this.focusKey) : playerOfKey(players, e.text));
      return true;
    }
    if (e.action === "confirm") {
      if (!e.repeat) void this.start();
      return true;
    }
    const stopped = this.countdown.cancel();
    if (e.action === "up" || e.action === "down") {
      const players = this.session.players();
      const i = players.findIndex((p) => p.key === this.focusKey) + (e.action === "up" ? -1 : 1);
      if (players[i]) this.focusKey = players[i].key;
    } else if (stopped) this.sound = "back";
    else return false; // Esc: back to song select (the sing screen's)
    this.render();
    return true;
  }

  private stop(close: boolean): void {
    if (this.disposed) return;
    this.disposed = true;
    window.clearInterval(this.timer);
    this.session.dispose(close);
  }

  dispose(): void {
    this.stop(true);
  }
}
