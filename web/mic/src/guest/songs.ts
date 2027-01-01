// Songs tab: search the library (search as you type, infinite scroll, a "Filter" button
// whose sheet narrows the list to duets, one tag or one person's songs) and a details sheet
// with "Add to queue". The heart keeps favourites on this phone (favorites.ts); a song that
// is not there can be requested.
import { artistOf, shownTitle, type GuestSong } from "@ultragecko/pitch/queue.ts";
import { guestApi, GuestApiError, type SongFilters } from "./api.ts";
import { artistLine, cover, formatLength, h, tagChips } from "./dom.ts";
import { isFavorite, searchFavorites, toggleFavorite } from "./favorites.ts";
import { flagButton } from "./flag.ts";
import { askName, closeSheet, openSheet, toast } from "./sheet.ts";
import { store } from "./store.ts";

const PAGE = 30;
/** The next page is fetched when the end of the list is this close to the viewport. */
const MARGIN_PX = 800;

export class SongsTab {
  private readonly input = document.getElementById("search") as HTMLInputElement;
  private readonly list = document.getElementById("songs")!;
  private readonly count = document.getElementById("songs-count")!;
  private readonly more = document.getElementById("songs-more")!;
  private readonly filterBtn = document.getElementById("filter") as HTMLButtonElement;
  private readonly filterLabel = document.getElementById("filter-label")!;
  private readonly favBtn = document.getElementById("favorites") as HTMLButtonElement;
  private readonly request = document.getElementById("songs-request")!;
  /** Only the favourites. */
  private onlyFavorites = false;
  private query = "";
  private filters: SongFilters = { duet: null, keyword: null, origin: null };
  private origins: string[] = [];
  private keywords: string[] = [];
  /** Re-renders the open filter sheet (null: closed). */
  private filterSheet: (() => void) | null = null;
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
    // Load the next page well before the end of the list comes into view. An entry may be
    // stale: one computed while the list was still empty can arrive after the first page
    // was added and moved the end far down, so where the end is now decides.
    new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && this.nearEnd() && this.loadMore(), {
      rootMargin: `${MARGIN_PX}px 0px`,
    }).observe(this.more);
    this.more.addEventListener("click", () => {
      if (this.error) this.loadMore();
    });
    this.filterBtn.addEventListener("click", () => this.openFilters());
    this.favBtn.append(heart());
    this.favBtn.addEventListener("click", () => {
      this.onlyFavorites = !this.onlyFavorites;
      this.favBtn.setAttribute("aria-pressed", String(this.onlyFavorites));
      this.favBtn.classList.toggle("active", this.onlyFavorites);
      this.search(this.input.value, true);
    });
    document.getElementById("request-song")!.addEventListener("click", () => void requestSong(this.query.trim()));
    store.subscribe(() => this.refreshMarks());
    // What could not be loaded is, once the game is there again.
    store.onConnection((c) => c && this.error && this.loadMore());
  }

  /** First shown: load the first page (not before, so a mic-only guest costs nothing). */
  show(): void {
    if (this.started) return;
    this.started = true;
    this.search("");
    this.renderFilterButton();
    void Promise.all([guestApi.origins().catch(() => []), guestApi.keywords().catch(() => [])]).then(([origins, keywords]) => {
      this.origins = origins.map((o) => o.value);
      this.keywords = keywords.map((o) => o.value);
      this.renderFilterButton();
      this.filterSheet?.();
    });
  }

  /** The active filters, plainly ("Duets", "Christmas", "Library: Juno"). */
  private activeFilters(): string[] {
    const f = this.filters;
    return [
      f.duet === true ? "Duets" : f.duet === false ? "No duets" : "",
      f.keyword ?? "",
      f.origin ? `Library: ${f.origin}` : "",
    ].filter(Boolean);
  }

  private renderFilterButton(): void {
    const active = this.activeFilters();
    this.filterLabel.textContent = active.length ? active.join(" · ") : "Filter";
    this.filterBtn.classList.toggle("active", active.length > 0);
    this.filterBtn.setAttribute("aria-label", active.length ? `Filter: ${active.join(", ")}` : "Filter songs");
  }

  private setFilters(f: Partial<SongFilters>): void {
    this.filters = { ...this.filters, ...f };
    this.renderFilterButton();
    this.filterSheet?.();
    this.search(this.input.value, true);
  }

  /**
   * The filter sheet: duets (all / only / none), a tag (only when the library has `#TAGS`),
   * whose library (the origin; only with two or more origins), "Clear filters". Every tap applies
   * at once; the list behind it follows.
   */
  private openFilters(): void {
    const body = h("div", "filter-sheet");
    const group = <T,>(label: string, choices: [string, T][], current: T, set: (v: T) => void) =>
      h(
        "section",
        "filter-group",
        h("h3", "filter-group-title", label),
        h(
          "div",
          { class: "origin-chips filter-chips", role: "group", "aria-label": label },
          ...choices.map(([text, v]) =>
            h("button", { type: "button", class: "origin-chip", "aria-pressed": String(v === current), onclick: () => set(v) }, text),
          ),
        ),
      );
    const render = () => {
      const f = this.filters;
      const parts: (HTMLElement | null)[] = [
        h("h2", "sheet-title", "Filter songs"),
        group<boolean | null>("Duets", [["All", null], ["Only duets", true], ["No duets", false]], f.duet, (duet) => this.setFilters({ duet })),
        this.keywords.length
          ? group<string | null>("Tag", [["All", null], ...this.keywords.map((k): [string, string] => [k, k])], f.keyword, (keyword) => this.setFilters({ keyword }))
          : null,
        this.origins.length >= 2
          ? group<string | null>("Library", [["Everyone's", null], ...this.origins.map((o): [string, string] => [o, o])], f.origin, (origin) => this.setFilters({ origin }))
          : null,
        h(
          "div",
          "filter-actions",
          h(
            "button",
            { type: "button", class: "secondary filter-clear", disabled: this.activeFilters().length === 0, onclick: () => this.setFilters({ duet: null, keyword: null, origin: null }) },
            "Clear filters",
          ),
          h("button", { type: "button", class: "primary", "data-close": "" }, "Done"),
        ),
      ];
      body.replaceChildren(...parts.filter((p): p is HTMLElement => p !== null));
    };
    render();
    this.filterSheet = render;
    openSheet(body, () => {
      this.filterSheet = null;
    });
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

  /** The end of the list is within MARGIN_PX of the viewport (and the tab is shown). */
  private nearEnd(): boolean {
    if (this.more.getClientRects().length === 0) return false;
    return this.more.getBoundingClientRect().top < innerHeight + MARGIN_PX;
  }

  private loadMore(): void {
    if (this.loading || (this.total >= 0 && this.items.length >= this.total)) return;
    if (this.onlyFavorites) {
      this.error = false;
      const f = this.filters;
      this.items = searchFavorites(this.query).filter(
        (s) => (f.duet === null || s.duet === f.duet) && (!f.keyword || s.keywords.includes(f.keyword)) && (!f.origin || s.origins.includes(f.origin)),
      );
      this.total = this.items.length;
      this.list.replaceChildren(...this.items.map((s) => this.row(s)));
      this.renderMeta();
      return;
    }
    this.loading = true;
    this.error = false;
    this.renderMeta();
    const abort = new AbortController();
    this.abort = abort;
    guestApi
      .songs(this.query, this.filters, this.items.length, PAGE, abort.signal)
      .then((page) => {
        if (this.abort !== abort) return;
        this.loading = false;
        this.total = page.total;
        this.items.push(...page.items);
        this.list.append(...page.items.map((s) => this.row(s)));
        this.renderMeta();
        // Short pages may leave the sentinel in view: keep going.
        requestAnimationFrame(() => {
          if (this.nearEnd()) this.loadMore();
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
    const active = this.activeFilters();
    const n = `${this.total} ${this.onlyFavorites ? (this.total === 1 ? "favourite" : "favourites") : this.total === 1 ? "song" : "songs"}`;
    // Under every finished search, also one that found something else.
    this.request.hidden = !q || this.onlyFavorites || this.total < 0 || this.items.length < this.total;
    const filtered = active.length ? ` (${active.join(" · ")})` : "";
    this.count.textContent = this.total < 0 ? "" : q ? `${n} for “${q}”${filtered}` : `${n}${filtered}`;
    if (this.error) this.more.textContent = "Couldn't load songs. Tap to retry.";
    else if (this.loading) this.more.textContent = "Loading…";
    else if (this.total === 0 && this.onlyFavorites) {
      this.more.textContent = q || active.length ? "No favourites match." : "No favourites yet. Tap the heart next to a song.";
    } else if (this.total === 0) {
      this.more.textContent = q
        ? active.length
          ? "No songs match with these filters."
          : "No songs match. Try fewer letters."
        : active.length
          ? "No songs with these filters."
          : "No songs yet.";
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
        { type: "button", class: "song-hit", onclick: () => void (this.onlyFavorites ? openFavorite(s) : openSong(s)) },
        cover(s, guestApi.coverUrl(s, 64), "cover thumb"),
        h(
          "span",
          "song-text",
          h("span", "song-title", shownTitle(s)),
          artistLine(s),
        ),
        marks,
      ),
      heartButton(s, "song-fav"),
    );
    this.fillMarks(s, marks);
    return li;
  }

  private fillMarks(s: GuestSong, marks: HTMLElement): void {
    const pos = store.position(s.id);
    const playing = store.view?.now_playing?.song.id === s.id;
    marks.replaceChildren(
      ...[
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

function heart(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "heart");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M12 20.5 4.3 12.8a5 5 0 0 1 7.1-7.1l.6.6.6-.6a5 5 0 0 1 7.1 7.1z");
  svg.append(path);
  return svg;
}

/** Marks a song as a favourite; every heart of the song on the page follows. */
function heartButton(s: GuestSong, cls: string): HTMLButtonElement {
  const show = (b: Element) => {
    const on = isFavorite(s.id);
    b.setAttribute("aria-pressed", String(on));
    b.setAttribute("aria-label", on ? "Remove from favourites" : "Add to favourites");
  };
  const b = h("button", { type: "button", class: `fav ${cls}`, "data-fav": s.id });
  b.append(heart());
  show(b);
  b.addEventListener("click", () => {
    toggleFavorite(s);
    document.querySelectorAll(`[data-fav="${CSS.escape(s.id)}"]`).forEach(show);
  });
  return b;
}

/** A favourite as it was when it was marked: the library may have changed since. */
async function openFavorite(s: GuestSong): Promise<void> {
  try {
    openSong(await guestApi.song(s.id));
  } catch (e) {
    if (e instanceof GuestApiError && e.status === 404) toast("This song isn't in the library right now.", "error");
    else openSong(s);
  }
}

/** Asks for a song the library does not have, or for another version of one (`typed`: what was searched for). */
async function requestSong(typed: string): Promise<void> {
  const name = await askName(false, "Your name is shown next to the songs you ask for.");
  if (!name) return;
  const title = h("input", { id: "request-title", maxlength: 80, autocomplete: "off", placeholder: "Title" });
  const artist = h("input", { id: "request-artist", maxlength: 80, autocomplete: "off", placeholder: "Artist (if you know)" });
  const note = h("input", { id: "request-note", maxlength: 80, autocomplete: "off", placeholder: "Note, e.g. “duet” or “the version from …”", "aria-label": "Note", enterkeyhint: "send" });
  title.value = typed.slice(0, 80);
  const send = h("button", { type: "submit", class: "primary" }, "Request");
  const form = h(
    "form",
    "name-form",
    h("h2", "sheet-title", "Request a song"),
    h("p", "sheet-text", "The host sees it in the game and can add it to the library later."),
    title,
    artist,
    note,
    send,
    h("button", { type: "button", class: "secondary", "data-close": "" }, "Cancel"),
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!title.value.trim()) {
      title.focus();
      return;
    }
    send.disabled = true;
    guestApi
      .requestSong(title.value, artist.value, note.value, name)
      .then((v) => {
        store.set(v);
        closeSheet();
        toast(`Requested: ${title.value.trim()}`);
      })
      .catch((e: unknown) => {
        send.disabled = false;
        const msg = e instanceof GuestApiError ? e.message : "No connection to the game. Try again.";
        toast(msg.charAt(0).toUpperCase() + msg.slice(1), "error");
      });
  });
  openSheet(form);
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
    formatLength(s.length_ms),
    s.has_video ? "Video" : null,
  ].filter((x): x is string => !!x);
  const content = h(
    "div",
    "song-detail",
    cover(s, guestApi.coverUrl(s, 240), "cover big"),
    h("h2", "sheet-title", shownTitle(s)),
    h("p", "detail-artist", artistOf(s), tagChips(s, "detail-tags")),
    h("div", "chips", chips.map((c) => h("span", "chip", c))),
    // #EDITION names game discs and song packs in real libraries: a quiet fact, never a tag.
    s.genres.length || s.editions.length
      ? h("p", "detail-meta", [...s.genres, s.editions.length ? `Edition: ${s.editions.join(", ")}` : ""].filter(Boolean).join(" · "))
      : null,
    s.keywords?.length ? h("p", "detail-meta detail-keywords", `Tags: ${s.keywords.join(", ")}`) : null,
    s.origins.length ? h("p", "detail-meta detail-origin", `Library: ${listOf(s.origins)}`) : null,
    status,
    add,
    h(
      "div",
      "detail-actions",
      heartButton(s, "detail-fav"),
      h("button", { type: "button", class: "secondary", "data-close": "" }, "Close"),
    ),
    flagButton(s),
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
    toast(pos ? `Added: ${shownTitle(s)} (#${pos} in the queue)` : `Added: ${shownTitle(s)}`);
  } catch (e) {
    btn.disabled = false;
    const msg = e instanceof GuestApiError ? e.message : "No connection to the game. Try again.";
    // The sheet may have been replaced by the name prompt; reopen the song if needed.
    if (!status.isConnected) openSong(s);
    toast(msg.charAt(0).toUpperCase() + msg.slice(1), "error");
  }
}
