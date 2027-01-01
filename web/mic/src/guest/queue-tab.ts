// Queue tab: what plays now, what comes next and who added it; the guest's own entries
// can be moved (among their own songs) and removed, others' can be voted up. Below are the
// songs guests asked for.
import { avatarFromName, parseAvatar } from "@ultragecko/pitch/gecko/avatar.ts";
import { geckoPicture } from "@ultragecko/pitch/gecko/picture.ts";
import { shownTitle, type NowPlaying, type QueueEntry, type QueueView } from "@ultragecko/pitch/queue.ts";
import { guestName, onNameChange } from "../identity.ts";
import { guestApi, GuestApiError } from "./api.ts";
import { artistLine, cover, h } from "./dom.ts";
import { flagButton } from "./flag.ts";
import { askName, toast } from "./sheet.ts";
import { store } from "./store.ts";

export class QueueTab {
  private readonly me = document.getElementById("queue-me")!;
  private readonly playing = document.getElementById("queue-playing")!;
  private readonly list = document.getElementById("queue")!;
  private readonly empty = document.getElementById("queue-empty")!;
  private readonly badge = document.getElementById("queue-badge")!;
  private readonly requests = document.getElementById("requests")!;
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
              ? `Your songs: ${you.queued} of ${you.max} · Votes left: ${you.votes_left} of ${you.max}`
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
    this.requests.hidden = v.requests.length === 0;
    this.requests.replaceChildren(
      h("h2", "requests-title", "Requested songs"),
      h(
        "ul",
        "song-list",
        v.requests.map((r) =>
          h(
            "li",
            "request",
            h("span", "song-text", h("span", "song-title", r.title), r.artist ? h("span", "song-artist", r.artist) : null, r.notes.length ? h("span", "request-note", r.notes.join(" · ")) : null),
            h("span", "entry-by", r.mine ? (r.count > 1 ? `You and ${r.count - 1} more` : "You") : r.count > 1 ? `${r.added_by} and ${r.count - 1} more` : r.added_by),
          ),
        ),
      ),
    );
  }

  /** Votes of a song, and the button that gives it one (it moves up one place). */
  private voteButton(e: QueueEntry, i: number): HTMLElement | null {
    const v = store.view;
    if (!v?.you || !v.config.enabled) return null;
    const why = e.voted ? "You voted for this song" : i < 2 ? "This song can't move up any further" : v.you.votes_left < 1 ? "No votes left" : null;
    return h(
      "button",
      {
        type: "button",
        class: e.voted ? "icon vote voted" : "icon vote",
        "aria-label": why ?? "Vote: move this song up one place",
        "aria-pressed": String(e.voted),
        disabled: why !== null,
        onclick: () => void this.act(() => guestApi.vote(e.id)),
      },
      e.votes ? `▲ ${e.votes}` : "▲",
    );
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
          e.votes ? h("span", "entry-votes", `▲ ${e.votes}`) : null,
        )
      : this.voteButton(e, i);
    return h(
      "li",
      { class: e.mine ? "entry mine" : "entry", "data-id": e.id },
      h("span", "entry-pos", String(i + 1)),
      cover(e.song, guestApi.coverUrl(e.song, 64), "cover thumb"),
      h(
        "span",
        "song-text",
        h("span", "song-title", shownTitle(e.song)),
        artistLine(e.song),
        addedByLine(e.mine, e.by_host, e.added_by),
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
    void this.act(() => guestApi.remove(e.id)).then((ok) => ok && toast(`Removed: ${shownTitle(e.song)}`));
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

/** "Added by Anna"; songs the host added carry no name. */
function addedByLine(mine: boolean, byHost: boolean, name: string): HTMLElement | null {
  const text = mine ? "Added by you" : byHost ? "" : `Added by ${name}`;
  return text ? h("span", "entry-by", text) : null;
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
        h("span", "song-title", shownTitle(np.song)),
        artistLine(np.song),
        np.added_by ? addedByLine(np.mine, np.by_host, np.added_by) : null,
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
              geckoPicture("idle", parseAvatar(l.gecko) ?? avatarFromName(l.name), "lane-gecko"),
              h("span", "lane-name", l.mine ? `${l.name} (you)` : l.name),
              h("b", "lane-score", l.score === null ? "–" : l.score.toLocaleString()),
            ),
          ),
        )
      : null,
    flagButton(np.song),
  );
}
