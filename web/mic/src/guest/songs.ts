// Songs tab: search the library (search as you type, infinite scroll, a row of chips to
// show only one person's songs when the library was merged from several) and a details
// sheet with "Add to queue".
import type { GuestSong } from "@ultragecko/pitch/queue.ts";
import { guestApi, GuestApiError } from "./api.ts";
import { cover, formatLength, h, variantLine } from "./dom.ts";
import { askName, closeSheet, openSheet, toast } from "./sheet.ts";
import { store } from "./store.ts";

const PAGE = 30;

export class SongsTab {
  private readonly input = document.getElementById("search") as HTMLInputElement;
  private readonly list = document.getElementById("songs")!;
  private readonly count = document.getElementById("songs-count")!;
  private readonly more = document.getElementById("songs-more")!;
  private readonly originChips = document.getElementById("origins")!;
  private query = "";
  /** Only songs from this origin; null: everyone's. */
  private origin: string | null = null;
  private origins: string[] = [];
  private items: GuestSong[] = [];
  private total = -1;
  private loading = false;
  private abort: AbortController | null = null;
  private timer = 0;
  private started = false;
  private error = false;

  constructor() {
    this.input.addEventListener("input", () => {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.search(this.input.value), 250);
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.input.blur(); // hide the keyboard to see results
    });
    // Load the next page well before the end of the list comes into view.
    new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && this.loadMore(), {
      rootMargin: "800px 0px",
    }).observe(this.more);
    this.more.addEventListener("click", () => {
      if (this.error) this.loadMore();
    });
    store.subscribe(() => this.refreshMarks());
  }

  /** First shown: load the first page (not before, so a mic-only guest costs nothing). */
  show(): void {
    if (this.started) return;
    this.started = true;
    this.search("");
    guestApi
      .origins()
      .then((list) => {
        this.origins = list.map((o) => o.value);
        this.renderOrigins();
      })
      .catch(() => {});
  }

  /** "Everyone" plus one chip per origin; nothing when the library has no origins. */
  private renderOrigins(): void {
    this.originChips.hidden = this.origins.length === 0;
    const chip = (label: string, value: string | null) =>
      h(
        "button",
        {
          type: "button",
          class: "origin-chip",
          "aria-pressed": String(this.origin === value),
          onclick: () => {
            if (this.origin === value) return;
            this.origin = value;
            this.renderOrigins();
            this.search(this.input.value, true);
          },
        },
        label,
      );
    this.originChips.replaceChildren(
      ...(this.origins.length ? [chip("Everyone", null), ...this.origins.map((o) => chip(o, o))] : []),
    );
  }

  private search(q: string, force = false): void {
    if (!force && q.trim() === this.query.trim() && this.total >= 0) return;
    this.query = q;
    this.abort?.abort();
    this.abort = null;
    this.items = [];
    this.total = -1;
    this.loading = false;
    this.list.replaceChildren();
    window.scrollTo({ top: 0 });
    this.loadMore();
  }

  private loadMore(): void {
    if (this.loading || (this.total >= 0 && this.items.length >= this.total)) return;
    this.loading = true;
    this.error = false;
    this.renderMeta();
    const abort = new AbortController();
    this.abort = abort;
    guestApi
      .songs(this.query, this.origin, this.items.length, PAGE, abort.signal)
      .then((page) => {
        if (this.abort !== abort) return;
        this.loading = false;
        this.total = page.total;
        this.items.push(...page.items);
        this.list.append(...page.items.map((s) => this.row(s)));
        this.renderMeta();
        // Short pages may leave the sentinel in view: keep going.
        requestAnimationFrame(() => {
          const r = this.more.getBoundingClientRect();
          if (r.top < innerHeight + 800) this.loadMore();
        });
      })
      .catch((e: unknown) => {
        if (this.abort !== abort || (e as Error).name === "AbortError") return;
        this.loading = false;
        this.error = true;
        this.renderMeta();
      });
  }

  private renderMeta(): void {
    const q = this.query.trim();
    const from = this.origin ? ` from ${this.origin}` : "";
    const n = `${this.total} ${this.total === 1 ? "song" : "songs"}`;
    this.count.textContent = this.total < 0 ? "" : q ? `${n}${from} for “${q}”` : `${n}${from}`;
    if (this.error) this.more.textContent = "Couldn't load songs. Tap to retry.";
    else if (this.loading) this.more.textContent = "Loading…";
    else if (this.total === 0) {
      this.more.textContent = q ? "No songs match. Try fewer letters." : this.origin ? `No songs from ${this.origin}.` : "No songs yet.";
    }
    else this.more.textContent = "";
  }

  private row(s: GuestSong): HTMLElement {
    const marks = h("span", "marks");
    const li = h(
      "li",
      { class: s.playable ? "song" : "song unplayable", "data-id": s.id },
      h(
        "button",
        { type: "button", class: "song-hit", onclick: () => openSong(s) },
        cover(s, guestApi.coverUrl(s, 64), "cover thumb"),
        h(
          "span",
          "song-text",
          h("span", "song-title", s.title),
          h("span", "song-artist", s.artist || "Unknown artist"),
          variantLine(s.variant, s.duet),
        ),
        marks,
      ),
    );
    this.fillMarks(s, marks);
    return li;
  }

  private fillMarks(s: GuestSong, marks: HTMLElement): void {
    const pos = store.position(s.id);
    const playing = store.view?.now_playing?.song.id === s.id;
    marks.replaceChildren(
      ...[
        s.duet ? h("span", "mark", "Duet") : null,
        !s.playable ? h("span", "mark bad", s.needs_conversion ? "Needs conversion" : "Can't play") : null,
        playing ? h("span", "mark on", "Playing") : pos ? h("span", "mark on", `#${pos} in queue`) : null,
      ].filter((x): x is HTMLElement => x !== null),
    );
  }

  /** Queue changed: update the "in queue" marks of the rows on screen. */
  private refreshMarks(): void {
    const byId = new Map(this.items.map((s) => [s.id, s]));
    for (const li of this.list.querySelectorAll<HTMLElement>("li.song")) {
      const s = byId.get(li.dataset.id ?? "");
      const marks = li.querySelector<HTMLElement>(".marks");
      if (s && marks) this.fillMarks(s, marks);
    }
  }
}

/** Why the song cannot be added right now, or null. */
function blocker(s: GuestSong): string | null {
  const v = store.view;
  if (!s.playable) {
    return s.needs_conversion
      ? "This song's audio needs converting before it can be sung."
      : "This song can't be played (its files are incomplete).";
  }
  if (v?.now_playing?.song.id === s.id) return "This song is playing right now.";
  const pos = store.position(s.id);
  if (pos) {
    const e = v!.entries[pos - 1];
    if (e.by_host && !e.mine) return `Already in the queue: #${pos}.`;
    return `Already in the queue: #${pos}, added by ${e.mine ? "you" : e.added_by}.`;
  }
  if (v && !v.config.enabled) return "The host has turned the song queue off.";
  if (v?.you && v.you.queued >= v.you.max) {
    return `You have ${v.you.queued} ${v.you.queued === 1 ? "song" : "songs"} waiting (the limit is ${v.you.max}). Once one is sung, or you remove one, you can add another.`;
  }
  return null;
}

export function openSong(s: GuestSong): void {
  const status = h("p", "sheet-status");
  const add = h("button", { type: "button", class: "primary add" }, "Add to queue");
  const render = () => {
    const why = blocker(s);
    add.hidden = why !== null;
    status.textContent = why ?? "";
    status.hidden = why === null;
  };
  render();
  add.addEventListener("click", () => void addSong(s, add, status));
  const chips = [
    s.year ? String(s.year) : null,
    ...s.languages,
    s.duet ? "Duet" : null,
    formatLength(s.length_ms),
    s.has_video ? "Video" : null,
  ].filter((x): x is string => !!x);
  const content = h(
    "div",
    "song-detail",
    cover(s, guestApi.coverUrl(s, 240), "cover big"),
    h("h2", "sheet-title", s.title),
    h("p", "detail-artist", s.artist || "Unknown artist"),
    h("div", "chips", chips.map((c) => h("span", c === "Duet" ? "chip accent" : "chip", c))),
    s.genres.length || s.editions.length ? h("p", "detail-meta", [...s.genres, ...s.editions].join(" · ")) : null,
    s.origins.length ? h("p", "detail-meta detail-origin", `From ${listOf(s.origins)}`) : null,
    status,
    add,
    h("button", { type: "button", class: "secondary", "data-close": "" }, "Close"),
  );
  // Keep the button state live while the sheet is open (someone else may add it).
  let unsub: (() => void) | null = null;
  openSheet(content, () => unsub?.());
  unsub = store.subscribe(render);
}

/** "Juno", "Juno & Felix", "Felix, Juno & Rosa". */
function listOf(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}

async function addSong(s: GuestSong, btn: HTMLButtonElement, status: HTMLElement): Promise<void> {
  const name = await askName(false, "Your name is shown next to the songs you add.");
  if (!name) return;
  btn.disabled = true;
  try {
    const entry = await guestApi.add(s.id, name);
    closeSheet();
    await store.waitFor((v) => v.entries.some((e) => e.id === entry.id));
    const pos = store.position(s.id);
    toast(pos ? `Added: ${s.title} (#${pos} in the queue)` : `Added: ${s.title}`);
  } catch (e) {
    btn.disabled = false;
    const msg = e instanceof GuestApiError ? e.message : "No connection to the game. Try again.";
    // The sheet may have been replaced by the name prompt; reopen the song if needed.
    if (!status.isConnected) openSong(s);
    toast(msg.charAt(0).toUpperCase() + msg.slice(1), "error");
  }
}
