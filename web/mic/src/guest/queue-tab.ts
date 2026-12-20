// Queue tab: what plays now, what comes next and who added it; the guest's own entries
// can be moved (among their own songs) and removed.
import { variantText, type NowPlaying, type QueueEntry, type QueueView } from "@ultragecko/pitch/queue.ts";
import { guestName, onNameChange } from "../identity.ts";
import { guestApi, GuestApiError } from "./api.ts";
import { cover, h, variantLine } from "./dom.ts";
import { geckoOf } from "./geckos.ts";
import { askName, toast } from "./sheet.ts";
import { store } from "./store.ts";

export class QueueTab {
  private readonly me = document.getElementById("queue-me")!;
  private readonly playing = document.getElementById("queue-playing")!;
  private readonly list = document.getElementById("queue")!;
  private readonly empty = document.getElementById("queue-empty")!;
  private readonly badge = document.getElementById("queue-badge")!;
  /** Entry whose remove button was tapped once (second tap removes). */
  private armed: number | null = null;
  private armTimer = 0;

  constructor() {
    store.subscribe((v) => this.render(v));
    onNameChange(() => store.view && this.render(store.view));
  }

  private render(v: QueueView): void {
    this.badge.textContent = String(v.entries.length);
    this.badge.hidden = v.entries.length === 0;

    const name = guestName();
    const you = v.you;
    const lines = [
      h(
        "p",
        "me-line",
        name ? h("span", {}, "You are ", h("b", {}, name)) : h("span", {}, "No name set yet"),
        h(
          "button",
          { type: "button", class: "link", onclick: () => void askName(true, "Shown next to the songs you add.") },
          name ? "Change" : "Set name",
        ),
      ),
      you
        ? h(
            "p",
            "me-line dim",
            v.config.enabled
              ? `Your songs in the queue: ${you.queued} of ${you.max}`
              : "The host has turned the song queue off.",
          )
        : null,
    ];
    this.me.replaceChildren(...lines.filter((x) => x !== null));

    this.playing.replaceChildren(...(v.now_playing ? [nowPlayingCard(v.now_playing)] : []));

    // Own entries can move up/down among the guest's own songs only.
    const mine = v.entries.filter((e) => e.mine).map((e) => e.id);
    this.list.replaceChildren(...v.entries.map((e, i) => this.row(e, i, mine)));
    this.empty.hidden = v.entries.length > 0;
  }

  private row(e: QueueEntry, i: number, mine: number[]): HTMLElement {
    const k = mine.indexOf(e.id);
    const controls = e.mine
      ? h(
          "span",
          "entry-actions",
          h(
            "button",
            {
              type: "button",
              class: "icon",
              "aria-label": "Move up (before your other songs)",
              disabled: k <= 0,
              onclick: () => void this.act(() => guestApi.move(e.id, "up")),
            },
            "↑",
          ),
          h(
            "button",
            {
              type: "button",
              class: "icon",
              "aria-label": "Move down (after your other songs)",
              disabled: k < 0 || k >= mine.length - 1,
              onclick: () => void this.act(() => guestApi.move(e.id, "down")),
            },
            "↓",
          ),
          h(
            "button",
            {
              type: "button",
              class: this.armed === e.id ? "icon remove armed" : "icon remove",
              "aria-label": "Remove from the queue",
              onclick: () => this.remove(e),
            },
            this.armed === e.id ? "Remove?" : "✕",
          ),
        )
      : null;
    return h(
      "li",
      { class: e.mine ? "entry mine" : "entry", "data-id": e.id },
      h("span", "entry-pos", String(i + 1)),
      cover(e.song, guestApi.coverUrl(e.song, 64), "cover thumb"),
      h(
        "span",
        "song-text",
        h("span", "song-title", e.song.title),
        h("span", "song-artist", e.song.artist || "Unknown artist"),
        addedByLine(e.mine, e.by_host, e.added_by, e.song.duet, e.song.variant),
      ),
      controls,
    );
  }

  /** Two taps remove: the first arms the button for 3 s. */
  private remove(e: QueueEntry): void {
    if (this.armed !== e.id) {
      this.armed = e.id;
      clearTimeout(this.armTimer);
      this.armTimer = window.setTimeout(() => {
        this.armed = null;
        if (store.view) this.render(store.view);
      }, 3000);
      if (store.view) this.render(store.view);
      return;
    }
    this.armed = null;
    void this.act(() => guestApi.remove(e.id)).then((ok) => ok && toast(`Removed: ${e.song.title}`));
  }

  private async act(fn: () => Promise<QueueView>): Promise<boolean> {
    try {
      store.set(await fn());
      return true;
    } catch (e) {
      toast(e instanceof GuestApiError ? e.message : "No connection to the game. Try again.", "error");
      return false;
    }
  }
}

/**
 * "Added by Anna · Duet"; songs the host added carry no name. A song sharing artist and title
 * with another one adds its variant label ("Added by Anna · 3:12").
 */
function addedByLine(mine: boolean, byHost: boolean, name: string, duet: boolean, variant?: string | null): HTMLElement | null {
  const parts = [mine ? "Added by you" : byHost ? "" : `Added by ${name}`, duet ? "Duet" : "", variantText(variant, duet ? ["Duet"] : [])].filter(Boolean);
  return parts.length ? h("span", "entry-by", parts.join(" · ")) : null;
}

function nowPlayingCard(np: NowPlaying): HTMLElement {
  const lanes = np.lanes.filter((l) => l.name);
  return h(
    "div",
    "playing-card",
    h("p", "kicker", "Now playing"),
    h(
      "div",
      "playing-row",
      cover(np.song, guestApi.coverUrl(np.song, 64), "cover thumb"),
      h(
        "span",
        "song-text",
        h("span", "song-title", np.song.title),
        h("span", "song-artist", np.song.artist),
        np.added_by ? addedByLine(np.mine, np.by_host, np.added_by, false, np.song.variant) : variantLine(np.song.variant, false),
      ),
    ),
    lanes.length
      ? h(
          "ul",
          "lanes",
          lanes.map((l) =>
            h(
              "li",
              { class: l.mine ? "lane mine" : "lane", style: l.color ? `--lane:${l.color}` : "" },
              h("img", { class: "lane-gecko", src: geckoOf(l.player).idle, alt: "" }),
              h("span", "lane-name", l.mine ? `${l.name} (you)` : l.name),
              h("b", "lane-score", l.score === null ? "–" : l.score.toLocaleString()),
            ),
          ),
        )
      : null,
  );
}
