/**
 * Song select: the compact queue card (count, next song, who added it, the keys) and the
 * queue manager overlay (host: reorder, remove, clear, sing an entry now).
 */
import { artistOf, shownTitle, type QueueEntry, type QueueView, type SongRequest } from "@ultragecko/pitch/queue.ts";
import { api } from "../api";
import type { InputEvent } from "../input";
import type { PreviewPlayer } from "../select/preview";
import { mics } from "../mics/manager";
import type { SoundName } from "../theme/sfx";
import { refuse } from "../theme/ui-sounds";
import { h, hueOf, initials } from "../ui/dom";
import { key } from "../ui/keys";
import { tagChips } from "../ui/tags";
import type { QueueClient } from "./client";
import { KEYS } from "./keys";

function cover(song: QueueEntry["song"], cls: string): HTMLElement {
  const el = h("div", cls, h("span", {}, initials(song.artist, shownTitle(song))));
  el.style.setProperty("--h", String(hueOf(song.artist + song.title)));
  if (song.has_cover) {
    const img = h("img", { alt: "", decoding: "async", loading: "lazy", src: api.coverUrl(song, 96) });
    img.addEventListener("error", () => img.remove());
    el.append(img);
  }
  return el;
}

/**
 * The guests' QR code (the phone page's URL, the same code as on the microphones screen),
 * tinted to sit quietly on the dark glass: dark modules on pale lavender, still a normal
 * high-contrast code for phone cameras.
 */
function guestQr(cls: string): HTMLElement {
  return h("div", `guest-qr ${cls}`, h("img", { src: "/qr.svg", alt: "QR code for guests", draggable: "false" }));
}

function guestUrl(): string {
  return mics().phones.phoneUrl || "…";
}

/** What the queue list needs of song select to play previews. */
export interface QueuePreview {
  readonly preview: PreviewPlayer;
  /** Previews the song selected in song select again. */
  resumePreview(): void;
  toggleMute(): void;
}

/** Keys held on a list: a song is only looked up once the selection rests this long. */
const PREVIEW_MS = 200;

/** Who added a guest's entry; nothing for songs added here (by the host). */
function addedBy(e: QueueEntry): string {
  return e.by_host ? "" : `added by ${e.added_by}`;
}

/** The small card in song select. */
export class QueueIndicator {
  readonly el = h("aside", { class: "queue-card", "data-sfx": "confirm" });
  private message = h("p", "queue-msg");
  private msgTimer = 0;

  constructor(
    client: QueueClient,
    private readonly onOpen: () => void,
    private readonly onNext: () => void,
  ) {
    this.el.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".queue-next-btn")) this.onNext();
      else this.onOpen();
    });
    client.subscribe((v) => this.render(v));
    // The guests' URL arrives with the phone hub's first message.
    let url = guestUrl();
    mics().onChange(() => {
      if (guestUrl() === url) return;
      url = guestUrl();
      if (this.last) this.render(this.last);
    });
  }

  private last: QueueView | null = null;

  set visible(v: boolean) {
    this.el.hidden = !v;
  }

  /** A short note in the card (e.g. "Added to the queue"). */
  flash(text: string, kind: "ok" | "error" = "ok"): void {
    this.message.textContent = text;
    this.message.className = `queue-msg ${kind}`;
    this.message.hidden = false;
    clearTimeout(this.msgTimer);
    this.msgTimer = window.setTimeout(() => (this.message.hidden = true), 3000);
  }

  private render(v: QueueView): void {
    this.last = v;
    const next = v.entries[0];
    const n = v.entries.length;
    const wishes = v.requests.length;
    this.el.classList.toggle("empty", !next);
    this.el.replaceChildren(
      h(
        "div",
        "queue-card-head",
        h("span", "queue-kicker", "Queue"),
        h("span", "queue-count", [n ? `${n} ${n === 1 ? "song" : "songs"}` : "empty", wishes ? `${wishes} requested` : ""].filter(Boolean).join(" · ")),
        h("span", "queue-keys", ...key(KEYS.add, "Add", "queueAdd"), ...key(KEYS.open, "List", "queueOpen")),
      ),
      next
        ? h(
            "div",
            "queue-next",
            cover(next.song, "queue-cover"),
            h(
              "div",
              "queue-next-text",
              h("p", "queue-next-label", "Next up"),
              h("p", "queue-next-title", shownTitle(next.song)),
              h("p", "queue-next-meta", artistOf(next.song), tagChips(next.song, "queue-tags"), addedBy(next) ? ` · ${addedBy(next)}` : ""),
            ),
            h("button", { class: "queue-next-btn", tabindex: -1 }, h("kbd", {}, KEYS.next), " Sing"),
          )
        : h(
            "div",
            "queue-join",
            guestQr("small"),
            h("p", "queue-empty-text", "Guests add songs from their phones: scan the code, or open ", h("span", "queue-url", guestUrl()), "."),
          ),
      this.message,
    );
    this.message.hidden = true;
  }
}

/** A small button on a row of the list; the row itself does not see the click. */
function rowTool(sign: string, label: string, run: () => void, sound: SoundName = "move"): HTMLElement {
  return h("button", { class: "queue-tool", tabindex: -1, title: label, "aria-label": label, "data-sfx": sound, onmousedown: (e: Event) => e.preventDefault(), onclick: (e: Event) => (e.stopPropagation(), run()) }, sign);
}

/**
 * Overlay listing the whole queue; the host can reorder, remove, clear or sing an entry. The
 * selected song plays its preview. Below are the songs guests miss in the library.
 */
export class QueueManager {
  /** A click on the backdrop (the element itself) closes it. */
  readonly el = h("div", { class: "queue-manager", "data-sfx-self": "back" });
  private list = h("ol", "queue-list");
  private index = 0;
  private clearArmed = false;
  private url = h("p", "queue-guests-url");
  open = false;
  private unsub: (() => void) | null = null;
  /** The song that is (or is about to be) previewed. */
  private heard: string | null = null;
  private previewTimer = 0;

  constructor(
    private readonly client: QueueClient,
    private readonly onSing: (e: QueueEntry) => void,
    private readonly songs: QueuePreview,
  ) {
    this.el.hidden = true;
    this.el.append(
      h(
        "div",
        "queue-panel",
        h("p", "queue-panel-title", "Song queue"),
        h(
          "div",
          "queue-panel-body",
          this.list,
          h(
            "aside",
            "queue-guests",
            guestQr("large"),
            this.url,
            h("p", "queue-guests-hint", "Guests scan this to add songs from their phones (same Wi-Fi)."),
          ),
        ),
        h(
          "p",
          "key-hint queue-panel-hints",
          ...key("↑↓", "Select"),
          ...key("Shift ↑↓", "Move"),
          ...key("Enter", "Sing now", "confirm"),
          ...key("Backspace", "Remove", "backspace"),
          ...key("Ctrl M", "Preview on/off", "mute"),
          ...key("Esc", "Close", "back"),
        ),
      ),
    );
    this.el.addEventListener("click", (e) => {
      if (e.target === this.el) this.close();
    });
  }

  show(): void {
    this.url.textContent = guestUrl();
    this.open = true;
    this.el.hidden = false;
    this.index = 0;
    this.clearArmed = false;
    this.heard = null;
    this.songs.preview.focus(null);
    this.unsub = this.client.subscribe(() => this.render());
    // Songs that were added to the library since they were asked for.
    if (this.requests.length) void this.client.checkRequests().catch(() => {});
  }

  close(): void {
    this.open = false;
    this.el.hidden = true;
    this.unsub?.();
    this.unsub = null;
    window.clearTimeout(this.previewTimer);
    this.songs.resumePreview();
  }

  private get requests(): SongRequest[] {
    return this.client.view?.requests ?? [];
  }

  /** Rows before the requests: the entries, then "Clear queue" (if any). */
  private queueRows(): number {
    const n = this.client.entries.length;
    return n ? n + 1 : 0;
  }

  private rows(): number {
    return this.queueRows() + this.requests.length;
  }

  /** Plays the preview of the selected song (nothing on the other rows). */
  private hear(): void {
    const id = this.client.entries[this.index]?.song.id ?? null;
    if (id === this.heard) return;
    this.heard = id;
    window.clearTimeout(this.previewTimer);
    const { preview } = this.songs;
    preview.focus(null);
    if (!id || preview.muted) return;
    this.previewTimer = window.setTimeout(() => {
      api
        .song(id)
        .then((song) => {
          if (this.open && this.heard === id) preview.focus(song);
        })
        .catch(() => {}); // not in the library any more: silence
    }, PREVIEW_MS);
  }

  private render(): void {
    const entries = this.client.entries;
    this.index = Math.max(0, Math.min(this.index, this.rows() - 1));
    this.hear();
    const rows = entries.map((e, i) =>
      h(
        "li",
        { class: i === this.index ? "queue-row focused" : "queue-row", "data-id": e.id, "data-sfx": "focus" },
        h("span", "queue-pos", String(i + 1)),
        cover(e.song, "queue-cover"),
        h(
          "div",
          "queue-row-text",
          h("p", "queue-row-title", shownTitle(e.song)),
          h("p", "queue-row-meta", artistOf(e.song), tagChips(e.song, "queue-tags")),
        ),
        // For the mouse, on the row it is over: what Shift ↑↓ and Backspace do.
        h("span", "queue-row-tools", rowTool("▲", "Move up", () => this.moveBy(i, -1)), rowTool("▼", "Move down", () => this.moveBy(i, 1)), rowTool("✕", "Remove", () => this.removeAt(i), "back")),
        h("span", "queue-row-by", [e.votes ? `▲ ${e.votes}` : "", e.by_host ? "" : e.added_by].filter(Boolean).join("  ")),
      ),
    );
    rows.forEach((r, i) =>
      r.addEventListener("click", () => {
        if (this.index === i) this.onSing(entries[i]);
        this.index = i;
        this.render();
      }),
    );
    const clear = h(
      "li",
      { class: this.index === entries.length ? "queue-row clear focused" : "queue-row clear", "data-sfx": "confirm" },
      this.clearArmed ? "Press Enter again to clear the whole queue" : "Clear queue",
    );
    clear.addEventListener("click", () => {
      this.index = entries.length;
      this.confirm();
    });
    const wishes = this.requests.map((r, i) => {
      const at = this.queueRows() + i;
      const row = h(
        "li",
        { class: this.index === at ? "queue-row wish focused" : "queue-row wish", "data-sfx": "focus" },
        h("span", "queue-pos", r.count > 1 ? `${r.count}×` : ""),
        h(
          "div",
          "queue-row-text",
          h("p", "queue-row-title", r.title),
          r.artist ? h("p", "queue-row-meta", r.artist) : null,
          r.notes.length ? h("p", "queue-row-note", r.notes.map((n) => `“${n}”`).join("  ")) : null,
        ),
        h("span", "queue-row-tools", rowTool("✓", "Tick off", () => this.removeAt(at), "back")),
        h("span", "queue-row-by", r.added_by),
      );
      row.addEventListener("click", () => {
        this.index = at;
        this.render();
      });
      return row;
    });
    this.list.replaceChildren(
      ...(entries.length
        ? [...rows, clear]
        : [h("li", "queue-row none", `The queue is empty. ${KEYS.add} in song select adds the focused song; guests add songs from their phones.`)]),
      ...(wishes.length ? [h("li", "queue-wishes", "Requested songs", h("span", {}, "not in the library · Backspace ticks one off")), ...wishes] : []),
    );
    this.list.querySelector(".focused")?.scrollIntoView({ block: "nearest" });
  }

  /** Moves an entry one place (refused past either end). */
  private moveBy(i: number, dir: number): void {
    const e = this.client.entries[i];
    const to = i + dir;
    if (!e || to < 0 || to >= this.client.entries.length) return refuse();
    this.index = to;
    void this.client.move(e.id, to);
  }

  /** Removes a row's song, or ticks its request off; false: a row with neither. */
  private removeAt(i: number): boolean {
    const entry = this.client.entries[i];
    const wish = this.requests[i - this.queueRows()];
    if (entry) void this.client.remove(entry.id);
    else if (wish) void this.client.requestDone(wish.id).catch(() => {});
    else refuse(); // the Clear row or an empty queue
    return !!(entry ?? wish);
  }

  private confirm(): void {
    const entries = this.client.entries;
    if (this.index < entries.length) {
      this.close();
      this.onSing(entries[this.index]);
    } else if (entries.length && this.index === entries.length) {
      if (!this.clearArmed) {
        this.clearArmed = true;
        this.render();
      } else {
        this.clearArmed = false;
        void this.client.clear();
      }
    } else refuse(); // the queue is empty, or a request: nothing to sing
  }

  /** The interface sound for the input just handled (theme/ui-sounds.ts); undefined: the usual one. */
  sound: SoundName | null | undefined = undefined;

  handleInput(e: InputEvent): boolean {
    const entries = this.client.entries;
    const focused = entries[this.index];
    this.sound = undefined;
    if (e.action !== "confirm") this.clearArmed = false;
    switch (e.action) {
      case "up":
      case "down": {
        const dir = e.action === "up" ? -1 : 1;
        if (e.fine && focused) {
          this.moveBy(this.index, dir); // Shift
        } else if (e.fine) refuse(); // nothing to move (the Clear row, an empty queue)
        else this.index = Math.max(0, Math.min(this.rows() - 1, this.index + dir));
        break;
      }
      case "home":
        this.index = 0;
        break;
      case "end":
        this.index = Math.max(0, this.rows() - 1);
        break;
      case "backspace":
        this.sound = this.removeAt(this.index) ? "back" : null;
        break;
      case "mute":
        this.songs.toggleMute();
        this.heard = null; // the selected song plays again
        break;
      case "confirm":
        this.confirm();
        return true;
      case "back":
      case "queueOpen":
        this.close();
        this.sound = "back";
        return true;
      default:
        // Swallow everything else (typing must not reach the search behind the overlay).
        this.sound = null;
        return true;
    }
    this.render();
    return true;
  }
}
