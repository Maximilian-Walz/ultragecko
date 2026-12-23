/**
 * Song select: a virtualised cover grid with a details panel for the focused song, a
 * toolbar (search, sort, random, one "Filter" control, settings, quit), type-to-search and an
 * audio preview. The Filter control opens a small panel (duets, tag, whose library);
 * Ctrl+D / Ctrl+T / Ctrl+O cycle one filter each without opening it. A quiet "Update available" note sits at the end of the key hints when the shell
 * found a newer release (Ctrl+U or a click opens the releases page).
 *
 * Start: the search field is focused and no song is selected (nothing previews; the detail
 * panel shows how to search or browse). Typing there searches; ↓ or Enter goes into the
 * list onto the first song, which then previews. A song is selected (`focusIndex` ≥ 0) from
 * then on, also while the toolbar has the focus (Esc or ↓ comes back to it); returning from
 * a song selects that song (`sung`), and other screens leave the state as it was.
 *
 * Operated by `Action`s (keyboard today, gamepad later) and by mouse. Only the rows in
 * view (plus a margin) exist in the DOM, and song pages are fetched on demand, so it stays
 * smooth with libraries of many thousands of songs.
 *
 * Scrolling is animated here, per animation frame (`tick`), not with the browser's smooth
 * scrolling: a `scrollTo({behavior: "smooth"})` issued while one is still running restarts
 * Chromium's animation from its slow start, so with key repeat (30 calls/s) the view
 * barely moved and the cursor ran far off screen until the key was released. Every frame
 * the view is also clamped so the focused tile is fully visible. Holding ↑/↓ scrolls
 * continuously (at the keyboard's repeat rate, accelerating after a second) with the focused
 * row kept in the middle; covers of tiles that fly by are only loaded once the view stops.
 */
import { shell, type UpdateInfo } from "../bridge";
import { api, ApiError, unplayableReason, type Highscore, type OriginCount, type SongDetail, type SongSummary, type SortKey } from "../api";
import { tagChips } from "../ui/tags";
import { artistOf, shownTitle } from "@ultragecko/pitch/queue.ts";
import type { Action, InputEvent } from "../input";
import { PreviewPlayer } from "../select/preview";
import { SongList } from "../select/song-list";
import { settings } from "../settings";
import type { SoundName } from "../theme/sfx";
import { refuse } from "../theme/ui-sounds";
import { formatTime, h, hueOf, initials } from "../ui/dom";
import type { Screen } from "./screen";

const SORTS: { key: SortKey; label: string; order?: "asc" | "desc" }[] = [
  { key: "relevance", label: "Best match" },
  { key: "artist", label: "Artist" },
  { key: "title", label: "Title" },
  { key: "year", label: "Year" },
  { key: "added", label: "Recently added", order: "desc" },
];

const LEGACY_VIDEO = /\.(avi|divx|mpe?g|mpe|m1v|m2v|vob|flv|wmv|asf|rm|rmvb)$/i;
const TOOLBAR = ["search", "sort", "random", "filter", "preview", "mics", "settings", "quit"] as const;
type ToolbarItem = (typeof TOOLBAR)[number];

/** The filters (rows of the filter panel, in order). */
type FilterKey = "duet" | "keyword" | "origin";
type FilterValue = string | boolean | null;
interface FilterChoice {
  value: FilterValue;
  /** In the panel ("Only duets"). */
  label: string;
  /** In the toolbar while active ("Duets"); none for "all". */
  short?: string;
}
interface FilterRow {
  key: FilterKey;
  label: string;
  choices: FilterChoice[];
}

/** Single key press: scroll animation length (ms). */
const STEP_SCROLL_MS = 180;
/** Holding ↑/↓: full repeat-rate speed for this long, then accelerate... */
const HOLD_ACCEL_AFTER_MS = 1200;
/** ...over this long... */
const HOLD_ACCEL_RAMP_MS = 2000;
/** ...up to this factor. */
const HOLD_ACCEL_MAX = 2.5;
/** A hold without a repeat event for this long has ended (missed keyup, window blur). */
const HOLD_TIMEOUT_MS = 180;
/** Random song: focus hops over tiles in view, then the view travels to the pick. */
const SHUFFLE_HOP_MS = 320;
const SHUFFLE_HOP_EVERY_MS = 55;
const SHUFFLE_TRAVEL_MS = 380;
/** While the library is scanned: its status is polled this often... */
const SCAN_POLL_MS = 1000;
/** ...and the list refreshed (in place, keeping the focused song) at most this often. */
const SCAN_REFRESH_MS = 4000;
/** Song details kept for the panel (each holds a full chart). */
const DETAIL_CACHE_MAX = 50;

const easeOut = (p: number) => 1 - (1 - p) ** 3;
const easeInOut = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Holding ↑ or ↓: the focus moves continuously; `x` is the (fractional) row. */
interface Hold {
  dir: 1 | -1;
  x: number;
  col: number;
  t0: number;
  lastFrame: number;
  lastRepeat: number;
  /** Smoothed key-repeat interval (ms): one row per repeat before accelerating. */
  interval: number;
  /** View offset when the hold started; blended out so the start has no jump. */
  offset0: number | null;
}

interface Shuffle {
  target: number;
  t0: number;
  nextHop: number;
  hop: HTMLElement | null;
  from: number | null;
  to: number;
}

export interface SongSelectCallbacks {
  onSing(song: SongSummary): void;
  onSettings(): void;
  onMics(): void;
  onQuit(): void;
}

export class SongSelectScreen implements Screen {
  readonly el: HTMLElement;
  readonly preview = new PreviewPlayer();
  list: SongList | null = null;
  query = "";
  sortIndex = 1;
  private sortChosen = false;
  /** The selected song's index in the list; -1: none (search focused, nothing previews). */
  focusIndex = -1;
  private zone: "grid" | "toolbar" = "toolbar";
  private toolIndex = 0;
  /** Origins in the library (whose collection songs came from); the filter needs two. */
  private origins: OriginCount[] = [];
  /** `#TAGS` keywords in the library; empty: no tag filter. */
  private keywords: OriginCount[] = [];
  /** Active origin filter, null: all songs. */
  origin: string | null = null;
  /** Duet filter: true only duets, false no duets, null all songs. */
  duet: boolean | null = null;
  /** Tag filter (a `#TAGS` keyword), null: all songs. */
  keyword: string | null = null;
  /** The filter panel is open, and its focused row. */
  filterOpen = false;
  private filterRow = 0;

  // DOM
  private searchText = h("span", "search-text");
  private searchClear = h(
    "span",
    { class: "search-clear", title: "Clear search (Esc)" },
    h("kbd", {}, "Esc"),
    h("span", "search-clear-x", "×"),
  );
  private searchBox = h("div", "tool search", icon("search"), this.searchText, this.searchClear);
  private sortBtn = h("div", "tool sort");
  /** ": Duets · Christmas" after the word "Filter" (only this part is cut short). */
  private filterLabel = h("span", "filter-label");
  private filterBtn = h(
    "div",
    { class: "tool filter", title: "Filter: duets, tags, whose library (Ctrl+F)" },
    icon("filter"),
    h("span", "filter-word", "Filter"),
    this.filterLabel,
  );
  private filterPanel = h("div", { class: "filter-panel", hidden: true, role: "dialog", "aria-label": "Filter" });
  private filterAnchor = h("div", "filter-anchor", this.filterBtn, this.filterPanel);
  private randomBtn = h("div", { class: "tool random", title: "Random song (Ctrl+R)" }, icon("random"), "Random");
  private previewLabel = h("span", {});
  private previewIcon = icon("sound");
  private previewBtn = h("div", { class: "tool preview-toggle", title: "Preview sound on/off (Ctrl+M)" }, this.previewIcon, this.previewLabel);
  private hints = h("div", "key-hint select-hints");
  /** "Update available: 0.2.0" (setUpdate); hidden while there is none. */
  private updateNote = h("button", { class: "update-note", tabindex: -1, hidden: true, title: "Open the download page in your browser (Ctrl+U)" });
  private micsBtn = h("div", "tool", icon("mic"), "Microphones");
  private settingsBtn = h("div", "tool", icon("settings"), "Settings");
  private quitBtn = h("div", "tool quiet", "Quit");
  private countEl = h("span", "song-count");
  private scroller = h("div", "grid-scroller");
  private inner = h("div", "grid-inner");
  private message = h("div", "grid-message");
  private detail = h("aside", "detail");

  // Grid geometry (px), recomputed on resize.
  private cols = 5;
  private tileW = 0;
  private tileH = 0;
  private gap = 0;
  private tiles = new Map<number, HTMLElement>();
  private detailCache = new Map<string, SongDetail | Promise<SongDetail | null>>();
  private detailTimer = 0;
  private searchTimer = 0;
  private scanTimer = 0;
  /** A scan was seen running: when it ends, the list is fetched once more (it may be stale). */
  private sawScan = false;
  /** The library is being scanned (for the empty-list message). */
  private scanning = true;
  /** When the current list was requested (ms), and the scan (start) it was last refreshed for. */
  private listAt = 0;
  private refreshedFor: number | null = null;
  /** An in-place refresh (refresh()) is in flight. */
  private refreshing = false;
  /** The scan ended and its final refresh is not swapped in yet. */
  private finalRefresh = false;
  private renderQueued = false;
  private mounted = false;
  // Scrolling (see the header comment).
  private scrollAnim: { from: number; to: number; t0: number; dur: number } | null = null;
  private hold: Hold | null = null;
  private shuffle: Shuffle | null = null;
  private shuffleToken = 0;
  private ticking = false;
  private detailTimerQueued = 0;
  private resizeObs = new ResizeObserver(() => this.measure());
  /** The song sung last (set when a song starts): selected when this screen is shown again. */
  private sungId: string | null = null;

  constructor(private readonly cb: SongSelectCallbacks) {
    this.scroller.append(this.inner);
    this.scroller.addEventListener("scroll", () => this.queueRender(), { passive: true });
    // Wheel or scrollbar: the user scrolls; stop animating against them.
    const userScroll = () => {
      this.scrollAnim = null;
    };
    this.scroller.addEventListener("wheel", userScroll, { passive: true });
    this.scroller.addEventListener("pointerdown", userScroll, { passive: true });
    // Click sounds (theme/ui-sounds.ts): as the same action by key.
    this.searchBox.dataset.sfx = "move";
    this.searchClear.dataset.sfx = "back";
    this.randomBtn.dataset.sfx = "random";
    this.previewBtn.dataset.sfx = "move";
    for (const b of [this.sortBtn, this.filterBtn, this.micsBtn, this.settingsBtn, this.quitBtn]) b.dataset.sfx = "confirm";
    this.searchBox.addEventListener("click", () => this.focusTool("search"));
    this.searchClear.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setQuery("");
    });
    this.sortBtn.addEventListener("click", () => this.cycleSort());
    this.filterBtn.addEventListener("click", () => {
      this.focusTool("filter");
      this.toggleFilters();
    });
    // A click anywhere else closes the panel (it sounds like Esc).
    this.filterPanel.addEventListener("click", (e) => e.stopPropagation());
    this.randomBtn.addEventListener("click", () => void this.random());
    this.previewBtn.addEventListener("click", () => this.toggleMute());
    this.settingsBtn.addEventListener("click", () => this.cb.onSettings());
    this.micsBtn.addEventListener("click", () => this.cb.onMics());
    this.quitBtn.addEventListener("click", () => this.cb.onQuit());
    this.updateNote.addEventListener("click", () => this.openUpdate());
    this.el = h(
      "div",
      "screen select",
      h(
        "header",
        "select-bar",
        h("div", "brand wordmark", h("span", "wm-ultra", "ultra"), h("span", "wm-gecko", "gecko")),
        this.searchBox,
        this.sortBtn,
        this.randomBtn,
        this.filterAnchor,
        // The count takes the rest of the row (it is the bar's spacer): see style.css.
        this.countEl,
        this.previewBtn,
        this.micsBtn,
        this.settingsBtn,
        this.quitBtn,
      ),
      h("main", "select-main", h("div", "grid-wrap", this.scroller, this.message), this.detail),
      h("footer", "select-foot", this.hints, this.updateNote),
    );
    this.preview.onState = () => this.renderDetail();
    this.el.addEventListener(
      "pointerdown",
      (e) => {
        if (this.filterOpen && e.target instanceof Node && !this.filterAnchor.contains(e.target)) this.closeFilters();
      },
      true,
    );
  }

  mount(): void {
    this.mounted = true;
    this.highscoreCache.clear();
    this.resizeObs.observe(this.scroller);
    this.preview.volume = settings.value.previewVolume;
    this.preview.setMuted(settings.value.previewMuted, null);
    this.loadFilters();
    if (!this.list) {
      // A fresh start (or a new library): the search field, nothing selected.
      this.zone = "toolbar";
      this.toolIndex = 0;
      this.reload();
    } else {
      this.measure();
      this.scrollToFocus(false);
      this.preview.focus(this.zone === "grid" ? this.focused() : null);
      this.renderDetail();
      // A scan that ran (or ended) while this screen was away: refresh when it is done.
      this.checkScan(this.list);
    }
    this.selectSung();
    this.renderToolbar();
  }

  /** A song starts (from here, the queue or anywhere): it is selected when this screen returns. */
  sung(songId: string): void {
    this.sungId = songId;
  }

  /**
   * After a song: select it in the list (in the grid, previewing). Usually it is the selected
   * song already; a song started elsewhere (the queue) is looked for near the selection. When
   * the list does not have it there (a search or filter excludes it, or it is far away in a
   * big library) the state stays as it was.
   */
  private selectSung(): void {
    const id = this.sungId;
    this.sungId = null;
    const list = this.list;
    if (!id || !list?.loaded) return;
    void (async () => {
      const at = this.focused()?.id === id ? this.focusIndex : await list.indexOf(id, Math.max(0, this.focusIndex), 2 * 120);
      if (this.list !== list || !this.mounted || at < 0) return;
      this.endShuffle(false);
      this.zone = "grid";
      if (at !== this.focusIndex) {
        this.focusIndex = at;
        this.scrollToFocus(false);
      }
      this.onFocusChanged();
      this.renderToolbar();
    })();
  }

  unmount(): void {
    this.mounted = false;
    this.resizeObs.disconnect();
    this.preview.stop();
    clearTimeout(this.scanTimer);
    this.hold = null;
    this.scrollAnim = null;
    this.endShuffle(false);
    this.closeFilters();
  }

  /** Shows (or with null hides) the "Update available" note. */
  setUpdate(u: UpdateInfo | null): void {
    this.updateNote.hidden = !u;
    this.updateNote.replaceChildren(...(u ? [h("span", "update-text", `Update available: ${u.latest}`), h("kbd", {}, "Ctrl U")] : []));
  }

  /** Ctrl+U (or a click on the note); refused when no update is shown. */
  private openUpdate(): boolean {
    if (this.updateNote.hidden) {
      refuse();
      return true;
    }
    shell?.openReleasePage?.();
    return true;
  }

  // --- data -------------------------------------------------------------------------------

  private sort() {
    return SORTS[this.sortIndex];
  }

  reload(): void {
    this.list?.dispose();
    const s = this.sort();
    const list = new SongList({
      q: this.query.trim() || undefined,
      sort: s.key,
      order: s.order,
      origin: this.origin ?? undefined,
      duet: this.duet ?? undefined,
      keyword: this.keyword ?? undefined,
    });
    this.list = list;
    this.listAt = Date.now();
    // A list fetched now is not stale: no final refresh needed for it.
    this.finalRefresh = false;
    // A new list in the grid selects its first song; with the toolbar focused (typing in the
    // search field) nothing is selected until the user goes into the list.
    this.focusIndex = this.zone === "grid" ? 0 : -1;
    this.hold = null;
    this.scrollAnim = null;
    this.endShuffle(false);
    for (const el of this.tiles.values()) el.remove();
    this.tiles.clear();
    list.onChange = () => {
      if (this.list !== list) return;
      this.updateCount();
      this.queueRender();
      this.renderDetail();
    };
    void list.init().then(() => {
      if (this.list !== list) return;
      this.measure();
      this.scroller.scrollTop = 0;
      this.onFocusChanged();
      this.renderHints(); // they depend on whether a song is selected
      this.checkScan(list);
      // First grid with songs (start-up milestone for shell/e2e/perf.mts).
      if (list.total > 0 && !performance.getEntriesByName("ug:grid").length) performance.mark("ug:grid");
    });
  }

  /**
   * The song folder was changed (Settings → Library): forget the list, the search, the origin
   * filter and cached details; the next mount loads the new library from the top.
   */
  resetLibrary(): void {
    this.list?.dispose();
    this.list = null;
    this.query = "";
    this.origin = null;
    this.origins = [];
    this.duet = null;
    this.keyword = null;
    this.keywords = [];
    this.closeFilters();
    this.focusIndex = -1;
    this.zone = "toolbar";
    this.toolIndex = 0;
    this.sungId = null;
    this.sawScan = false;
    this.finalRefresh = false;
    this.refreshedFor = null;
    clearTimeout(this.searchTimer);
    clearTimeout(this.scanTimer);
    this.detailCache.clear();
    this.highscoreCache.clear();
    this.preview.stop();
    for (const el of this.tiles.values()) el.remove();
    this.tiles.clear();
    this.renderToolbar();
  }

  /**
   * While the server is scanning (every start rescans), poll its status and refresh the
   * list in place now and then; when the scan ends, refresh once more. Refreshes keep the
   * focused song, the view and the toolbar focus (they never jump to the first song).
   */
  private checkScan(list: SongList): void {
    clearTimeout(this.scanTimer);
    void api
      .scan()
      .then((st) => {
        if (this.list !== list || !this.mounted) return;
        // Origins appear as the first scan indexes songs.
        if (st.running) this.loadFilters();
        // A scan that finished after (or about when) this list was requested: the last
        // songs may be missing from it (started_at has whole seconds, hence the margin).
        const endedMs = st.started_at && st.last ? st.started_at * 1000 + st.last.duration_ms : 0;
        const missed = !st.running && endedMs > 0 && this.refreshedFor !== st.started_at && endedMs + 1500 >= this.listAt;
        if (this.scanning !== st.running) {
          this.scanning = st.running;
          this.updateCount();
        }
        if (st.running) {
          this.sawScan = true;
          // One poll chain only (a refresh and a reload may both have asked).
          clearTimeout(this.scanTimer);
          this.scanTimer = window.setTimeout(() => {
            if (this.list !== list || !this.mounted) return;
            // An empty grid fills as soon as songs appear; a browsed one is refreshed less often.
            const every = list.total === 0 ? SCAN_POLL_MS : SCAN_REFRESH_MS;
            if (Date.now() - this.listAt >= every && !this.hold && !this.shuffle) this.refresh();
            else this.checkScan(list);
          }, SCAN_POLL_MS);
        } else if (this.sawScan || missed || this.finalRefresh) {
          // The scan ended: one more refresh (retried until it is swapped in).
          if (!this.finalRefresh) {
            this.refreshedFor = st.started_at ?? null;
            this.detailCache.clear();
            this.loadFilters();
          }
          this.sawScan = false;
          this.finalRefresh = true;
          if (this.hold || this.shuffle) {
            clearTimeout(this.scanTimer);
            this.scanTimer = window.setTimeout(() => this.checkScan(list), SCAN_POLL_MS);
          } else this.refresh();
        }
      })
      .catch((e: unknown) => {
        console.warn("scan status", e);
        // Try again later (a server restart, a busy machine): do not stop polling for good.
        if (this.list === list && this.mounted) {
          clearTimeout(this.scanTimer);
          this.scanTimer = window.setTimeout(() => this.checkScan(list), 5 * SCAN_POLL_MS);
        }
      });
    this.updateCount();
  }

  /**
   * Fetches the current query again and swaps it in place: the focused song stays focused
   * (found by id near its old index) and stays where it was on screen; the zone (grid or
   * toolbar/search) is untouched. A user action that replaces the list meanwhile wins.
   */
  private refresh(): void {
    const old = this.list;
    if (!old || this.refreshing) return;
    const focusedId = this.focused()?.id ?? null;
    const oldIndex = this.focusIndex;
    const next = new SongList(old.query);
    this.refreshing = true;
    this.listAt = Date.now();
    const done = (swapped: boolean) => {
      this.refreshing = false;
      if (swapped) this.finalRefresh = false;
      else next.dispose();
      const list = this.list;
      if (!list || !this.mounted) return;
      // Not swapped (the user moved meanwhile): try again a little later.
      clearTimeout(this.scanTimer);
      if (swapped) this.checkScan(list);
      else this.scanTimer = window.setTimeout(() => this.checkScan(list), SCAN_POLL_MS);
    };
    void (async () => {
      await next.init();
      if (this.list !== old || next.error) return done(false);
      let index = Math.min(oldIndex, Math.max(0, next.total - 1));
      if (focusedId) {
        const found = await next.indexOf(focusedId, oldIndex);
        if (this.list !== old) return done(false);
        if (found >= 0) index = found;
      }
      // The user moved meanwhile (or is holding a key / shuffling): try again next time.
      if (this.focusIndex !== oldIndex || this.hold || this.shuffle) return done(false);
      this.swapList(old, next, oldIndex, index);
      done(true);
    })();
  }

  private swapList(old: SongList, next: SongList, oldIndex: number, index: number): void {
    old.dispose();
    this.list = next;
    next.onChange = () => {
      if (this.list !== next) return;
      this.updateCount();
      this.queueRender();
      this.renderDetail();
    };
    const focusChanged = index !== oldIndex || old.get(oldIndex)?.id !== next.get(index)?.id;
    this.focusIndex = index;
    if (this.tileW) {
      // The new height first (the old one may be too short for the new scroll position).
      const rows = Math.ceil(next.total / this.cols);
      this.inner.style.height = `${rows * this.rowH()}px`;
      const shift = (Math.floor(index / this.cols) - Math.floor(oldIndex / this.cols)) * this.rowH();
      if (shift) {
        this.scroller.scrollTop += shift;
        if (this.scrollAnim) {
          this.scrollAnim.from += shift;
          this.scrollAnim.to += shift;
        }
      }
    }
    // Tiles whose index now holds another song are rebuilt now (in the same task as the
    // scroll shift, so nothing is ever drawn half-moved); the others stay.
    this.render();
    this.updateCount();
    if (focusChanged) this.onFocusChanged();
    else this.renderDetail();
  }

  /** Fetches the filter choices: origins and `#TAGS` keywords (rows exist only with choices). */
  private loadFilters(): void {
    const same = (a: OriginCount[], b: OriginCount[]) => a.length === b.length && a.every((o, i) => o.value === b[i].value);
    void Promise.all([api.origins(), api.keywords()])
      .then(([origins, keywords]) => {
        if (same(origins, this.origins) && same(keywords, this.keywords)) return;
        this.origins = origins;
        this.keywords = keywords;
        // A filter whose choice is gone (or whose row is hidden now) is cleared.
        if (this.origin !== null && (origins.length < 2 || !origins.some((o) => o.value === this.origin))) this.setFilter("origin", null);
        if (this.keyword !== null && !keywords.some((o) => o.value === this.keyword)) this.setFilter("keyword", null);
        this.filterRow = Math.min(this.filterRow, this.filterRows().length);
        this.renderToolbar();
      })
      .catch((e: unknown) => console.warn("filters", e));
  }

  private updateCount(): void {
    const l = this.list;
    if (!l) return;
    this.countEl.textContent = l.loaded ? `${l.total} ${l.total === 1 ? "song" : "songs"}` : "";
    let msg = "";
    if (l.error instanceof ApiError && l.error.code === "no_library") {
      msg = "No song folder. Choose one in Settings (F10) → Library.";
    } else if (l.error) msg = `Can't load songs: ${l.error.message}`;
    else if (l.loaded && l.total === 0) {
      const filters = this.filtered() ? ` with these filters (${this.activeFilters().join(" · ")})` : "";
      if (this.query) msg = `No songs match “${this.query}”${filters}.`;
      else if (filters) msg = `No songs${filters}. Esc shows all songs.`;
      else if (this.scanning) msg = "No songs found yet. Looking for songs in your folder…";
      else msg = "No songs in this folder. Choose your song folder in Settings (F10) → Library.";
    }
    this.message.textContent = msg;
    this.message.hidden = !msg;
  }

  focused(): SongSummary | null {
    return this.list?.get(this.focusIndex) ?? null;
  }

  // --- layout & rendering -----------------------------------------------------------------

  private measure(): void {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const width = this.inner.clientWidth;
    this.gap = 1.5 * rem;
    const minTile = 11.5 * rem;
    this.cols = Math.max(1, Math.floor((width + this.gap) / (minTile + this.gap)));
    this.tileW = (width - this.gap * (this.cols - 1)) / this.cols;
    this.tileH = this.tileW + 4.4 * rem;
    const rows = Math.ceil((this.list?.total ?? 0) / this.cols);
    this.inner.style.height = `${rows * (this.tileH + this.gap)}px`;
    for (const el of this.tiles.values()) el.remove();
    this.tiles.clear();
    this.render();
  }

  private queueRender(): void {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  private render(): void {
    const list = this.list;
    if (!list || !this.tileW) return;
    const rowH = this.tileH + this.gap;
    const top = this.scroller.scrollTop;
    const firstRow = Math.max(0, Math.floor(top / rowH) - 2);
    const lastRow = Math.ceil((top + this.scroller.clientHeight) / rowH) + 2;
    const from = firstRow * this.cols;
    const to = Math.min(list.total, (lastRow + 1) * this.cols);
    list.ensure(from, to);
    for (const [i, el] of this.tiles) {
      if (i < from || i >= to) {
        el.remove();
        this.tiles.delete(i);
      }
    }
    for (let i = from; i < to; i++) {
      const song = list.get(i);
      let el = this.tiles.get(i);
      if (el && el.dataset.id !== (song?.id ?? "")) {
        el.remove();
        el = undefined;
      }
      if (!el) {
        el = this.buildTile(i, song);
        const row = Math.floor(i / this.cols);
        const col = i % this.cols;
        el.style.transform = `translate(${col * (this.tileW + this.gap)}px, ${row * rowH}px)`;
        el.style.width = `${this.tileW}px`;
        this.inner.append(el);
        this.tiles.set(i, el);
      }
      el.classList.toggle("focused", i === this.focusIndex && this.zone === "grid" && !this.shuffle);
    }
    this.updateCount();
  }

  private buildTile(i: number, s: SongSummary | undefined): HTMLElement {
    const art = h("div", "tile-art");
    art.style.height = `${this.tileW}px`;
    if (!s) {
      art.classList.add("loading");
      return h("div", { class: "tile", "data-id": "", "data-i": i }, art);
    }
    art.append(placeholder(s));
    if (s.has_cover) {
      const img = h("img", { loading: "lazy", decoding: "async", alt: "", draggable: "false" });
      img.addEventListener("load", () => art.classList.add("has-img"));
      img.addEventListener("error", () => img.remove());
      // Tiles flying by while a key is held or a random song is picked: no cover requests;
      // loaded when the view stops (loadPendingCovers).
      const url = api.coverUrl(s, this.tileW);
      if (this.hold || this.shuffle) img.dataset.src = url;
      else img.src = url;
      art.append(img);
    }
    if (!s.playable) {
      art.append(h("div", "tile-blocked", h("span", {}, s.needs_conversion ? "Needs conversion" : "Can't play")));
      art.classList.add("unplayable");
    }
    const tile = h(
      "div",
      { class: "tile", "data-id": s.id, "data-i": i, "data-sfx": "focus" },
      art,
      h("p", "tile-title", shownTitle(s)),
      tileArtist(s),
    );
    tile.addEventListener("click", () => {
      this.endShuffle(false);
      if (this.focusIndex === i && this.zone === "grid") this.confirm();
      else {
        this.zone = "grid";
        this.setFocus(i);
        this.renderToolbar();
      }
    });
    return tile;
  }

  /** Toolbar items in order. */
  private toolbar(): ToolbarItem[] {
    return [...TOOLBAR];
  }

  private renderToolbar(): void {
    const tools: Record<ToolbarItem, HTMLElement> = {
      search: this.searchBox,
      sort: this.sortBtn,
      filter: this.filterBtn,
      random: this.randomBtn,
      preview: this.previewBtn,
      mics: this.micsBtn,
      settings: this.settingsBtn,
      quit: this.quitBtn,
    };
    const order = this.toolbar();
    this.toolIndex = Math.min(this.toolIndex, order.length - 1);
    for (const name of TOOLBAR) tools[name].classList.toggle("focused", this.zone === "toolbar" && order[this.toolIndex] === name);
    const active = this.activeFilters();
    this.filterLabel.textContent = active.length ? `: ${active.join(" · ")}` : "";
    this.filterBtn.title = active.length
      ? `Filter: ${active.join(" · ")} (Ctrl+F to change, Esc shows all songs)`
      : "Filter: duets, tags, whose library (Ctrl+F)";
    this.filterBtn.classList.toggle("active", active.length > 0);
    this.filterBtn.classList.toggle("open", this.filterOpen);
    this.renderFilterPanel();
    this.updateCount();
    this.searchText.textContent = this.query || "Type to search";
    this.searchBox.classList.toggle("empty", !this.query);
    this.searchBox.classList.toggle("active", !!this.query);
    this.sortBtn.textContent = `Sort: ${this.sort().label}`;
    const muted = settings.value.previewMuted;
    this.previewLabel.textContent = muted ? "Preview off" : "Preview on";
    this.previewIcon.replaceWith((this.previewIcon = icon(muted ? "soundOff" : "sound")));
    this.previewBtn.classList.toggle("off", muted);
    this.previewBtn.setAttribute("aria-pressed", String(!muted));
    this.renderHints();
    this.queueRender();
  }

  private renderHints(): void {
    const k = (key: string, label: string) => [h("kbd", {}, key), ` ${label}  `];
    if (this.filterOpen) {
      this.hints.replaceChildren(...k("↑↓", "Choose"), ...k("←→", "Change"), ...k("Ctrl F", "Done"), ...k("Esc", "Close"));
      return;
    }
    if (this.zone === "toolbar") {
      // Esc: the search, then the filters; then back to the selected song (none: to the search field).
      const esc = this.query
        ? k("Esc", "Clear search")
        : this.filtered()
          ? k("Esc", "All songs")
          : this.focusIndex >= 0
            ? k("Esc", "Back to the songs")
            : this.toolbar()[this.toolIndex] !== "search"
              ? k("Esc", "Search")
              : [];
      if (this.toolbar()[this.toolIndex] === "search") {
        this.hints.replaceChildren(
          ...k("A–Z", "Search"),
          ...k("↓", this.focusIndex >= 0 ? "Back to the songs" : "Browse"),
          ...k("←→", "Toolbar"),
          ...esc,
          ...k("Tab", "Sort"),
          ...k("Ctrl F", "Filter"),
          ...k("Ctrl R", "Random"),
        );
        return;
      }
      this.hints.replaceChildren(...k("←→", "Choose"), ...k("Enter", "Open"), ...k("A–Z", "Search"), ...esc);
      return;
    }
    this.hints.replaceChildren(
      ...k("↑↓←→", "Browse"),
      ...k("Enter", "Sing"),
      // While searching (or filtering), how to get out of it comes first.
      ...(this.query ? k("Esc", "Clear search") : this.filtered() ? k("Esc", "All songs") : k("A–Z", "Search")),
      ...k("Tab", "Sort"),
      ...k("Ctrl F", "Filter"),
      ...k("Ctrl R", "Random"),
      ...k("Ctrl M", settings.value.previewMuted ? "Preview on" : "Mute preview"),
      h("kbd", {}, "Home"),
      " ",
      ...k("End", "First / last"),
      // Nothing left to clear: Esc goes to the toolbar from anywhere in the list.
      ...(this.query || this.filtered() ? [] : k("Esc", "Menu")),
    );
  }

  private renderDetail(): void {
    const s = this.focused();
    if (!s) {
      // Nothing selected (the search field at start): how to find a song.
      const list = this.list;
      const idle = this.focusIndex < 0 && !!list?.loaded && !list.error;
      this.detail.replaceChildren(
        ...(idle
          ? [
              h("div", "detail-art detail-idle-art", icon("search")),
              h("h2", "detail-title", "Pick a song"),
              h("p", "detail-idle-text", list.total > 0 ? "Type to search, or press ↓ to browse." : "Type to search."),
              h("p", "detail-meta", h("kbd", {}, "Ctrl R"), " Random song"),
            ]
          : []),
      );
      return;
    }
    const cached = this.detailCache.get(s.id);
    const detail = cached && !(cached instanceof Promise) ? cached : null;
    const art = h("div", "detail-art", placeholder(s));
    if (s.has_cover) {
      const img = h("img", { alt: "", decoding: "async" });
      img.addEventListener("load", () => art.classList.add("has-img"));
      img.src = api.coverUrl(s, Math.min(this.detail.clientWidth || 512, window.innerHeight * 0.5));
      art.append(img);
    }
    const chips: HTMLElement[] = [];
    const video = detail?.media.video;
    if (s.has_video) {
      const legacy = video && LEGACY_VIDEO.test(video.declared);
      chips.push(h("span", legacy ? "chip warn" : "chip", legacy ? "Video: unsupported format" : "Video"));
    }
    for (const g of s.genres.slice(0, 2)) chips.push(h("span", "chip subtle", g));
    const length = s.notes_end_ms ? formatTime(s.notes_end_ms) : null;
    const facts = [s.year ? String(s.year) : null, ...s.languages].filter(Boolean).join(" · ");
    const playing = this.preview.playingId === s.id;
    // #EDITION names game discs and song packs in real libraries: a quiet fact, never a tag.
    const meta = [
      s.keywords?.length ? `Tags: ${s.keywords.join(", ")}` : "",
      s.editions.length ? `Edition: ${s.editions.join(", ")}` : "",
      length ? `Singing until ${length}` : "",
      s.origins.length ? `Library: ${listOf(s.origins)}` : "",
    ].filter(Boolean);
    const children: (HTMLElement | null)[] = [
      art,
      h("h2", "detail-title", shownTitle(s)),
      h("p", "detail-artist", artistOf(s), facts ? h("span", "detail-facts", ` · ${facts}`) : null, tagChips(s, "detail-tags")),
      chips.length ? h("div", "chips", chips) : null,
      meta.length ? h("p", "detail-meta", meta.join(" · ")) : null,
      s.playable
        ? h(
            "div",
            "detail-action",
            h("span", "sing-key", h("kbd", {}, "Enter"), " Sing"),
            playing ? h("span", "preview-on", h("span", "eq", h("i"), h("i"), h("i"), h("i")), "Preview") : null,
            this.preview.muted ? h("span", "preview-off", "Preview off") : null,
          )
        : h(
            "div",
            "detail-blocked",
            h("strong", {}, s.needs_conversion ? "Needs conversion" : "Can't play this song"),
            h("p", {}, unplayableReason(s, detail)),
          ),
      this.highscoreBlock(s),
    ];
    this.detail.replaceChildren(...children.filter((c): c is HTMLElement => c !== null));
  }

  private highscoreCache = new Map<string, Highscore[] | "loading">();

  /** Best three scores of the song, loaded with the detail. */
  private highscoreBlock(s: SongSummary): HTMLElement | null {
    const list = this.highscoreCache.get(s.id);
    if (!list || list === "loading" || list.length === 0) return null;
    return h(
      "div",
      "detail-scores",
      h("p", "detail-scores-title", "Highscores"),
      h(
        "ol",
        {},
        list.map((e) => h("li", {}, h("span", {}, e.player), h("small", {}, e.difficulty), h("b", {}, String(e.score)))),
      ),
    );
  }

  private loadHighscores(s: SongSummary): void {
    if (this.highscoreCache.has(s.id)) return;
    this.highscoreCache.set(s.id, "loading");
    api
      .highscores(s, 3)
      .then((list) => {
        this.highscoreCache.set(s.id, list);
        if (this.focused()?.id === s.id) this.renderDetail();
      })
      .catch(() => this.highscoreCache.delete(s.id));
  }

  private loadDetail(s: SongSummary): void {
    this.loadHighscores(s);
    const cached = this.detailCache.get(s.id);
    if (cached) {
      // Most recently used last (the Map keeps insertion order).
      this.detailCache.delete(s.id);
      this.detailCache.set(s.id, cached);
      return;
    }
    while (this.detailCache.size >= DETAIL_CACHE_MAX) this.detailCache.delete(this.detailCache.keys().next().value!);
    const p = api
      .song(s.id)
      .then((d) => {
        this.detailCache.set(s.id, d);
        if (this.focused()?.id === s.id) this.renderDetail();
        return d;
      })
      .catch(() => {
        this.detailCache.delete(s.id);
        return null;
      });
    this.detailCache.set(s.id, p);
  }

  // --- focus & navigation -----------------------------------------------------------------

  private setFocus(i: number, animate = true): void {
    const total = this.list?.total ?? 0;
    if (total === 0) return;
    const next = Math.max(0, Math.min(total - 1, i));
    if (next === this.focusIndex) return;
    this.focusIndex = next;
    this.scrollToFocus(animate);
    this.onFocusChanged();
  }

  private onFocusChanged(): void {
    this.queueRender();
    // Holding a key passes ~30-75 songs a second: refresh the details a few times a second.
    if (this.hold) {
      if (!this.detailTimerQueued) {
        this.detailTimerQueued = window.setTimeout(() => {
          this.detailTimerQueued = 0;
          this.renderDetail();
        }, 120);
      }
    } else this.renderDetail();
    const s = this.focused();
    this.preview.volume = settings.value.previewVolume;
    this.preview.focus(this.zone === "grid" ? s : null);
    clearTimeout(this.detailTimer);
    if (s) this.detailTimer = window.setTimeout(() => this.loadDetail(s), 150);
  }

  // --- scrolling --------------------------------------------------------------------------

  private rowH(): number {
    return this.tileH + this.gap;
  }

  /** Top of the tile at `index` in scroll coordinates (the scroller has padding). */
  private rowY(index: number): number {
    return this.inner.offsetTop + Math.floor(index / this.cols) * this.rowH();
  }

  private maxTop(): number {
    return Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
  }

  /** Smallest move from `base` that shows the focused row with a little context. */
  private restTop(base: number, index = this.focusIndex): number {
    if (index < 0) return base;
    const view = this.scroller.clientHeight;
    const y = this.rowY(index);
    const m = Math.min(this.rowH() * 0.3, Math.max(0, (view - this.tileH) / 2));
    let t = base;
    if (y - m < t) t = y - m;
    else if (y + this.tileH + m > t + view) t = y + this.tileH + m - view;
    return clamp(t, 0, this.maxTop());
  }

  /**
   * The focused tile must always be fully visible, whatever is animating (with room for
   * its focus ring when the view is tall enough).
   */
  private clampToFocus(top: number): number {
    if (this.focusIndex < 0) return clamp(top, 0, this.maxTop());
    const view = this.scroller.clientHeight;
    const y = this.rowY(this.focusIndex);
    const ring = Math.min(this.inner.offsetTop, Math.max(0, (view - this.tileH) / 2));
    const lo = y + this.tileH + ring - view;
    const hi = y - ring;
    return clamp(lo > hi ? y : clamp(top, lo, hi), 0, this.maxTop());
  }

  private scrollToFocus(animate: boolean): void {
    if (!this.tileW) return;
    const base = this.scrollAnim ? this.scrollAnim.to : this.scroller.scrollTop;
    const to = this.restTop(base);
    if (!animate) {
      this.scrollAnim = null;
      this.scroller.scrollTop = to;
      return;
    }
    if (Math.abs(to - this.scroller.scrollTop) < 0.5) {
      this.scrollAnim = null;
      return;
    }
    this.scrollAnim = { from: this.scroller.scrollTop, to, t0: performance.now(), dur: STEP_SCROLL_MS };
    this.startTicking();
  }

  private startTicking(): void {
    if (this.ticking) return;
    this.ticking = true;
    requestAnimationFrame(this.tick);
  }

  /** One animation frame: advance hold/shuffle/scroll, keep the focus in view, render. */
  private tick = (now: number): void => {
    this.ticking = false;
    if (!this.mounted || !this.tileW) return;
    const cur = this.scroller.scrollTop;
    let top = cur;
    let clampFocus = true;
    if (this.shuffle) {
      top = this.shuffleStep(now, cur);
      clampFocus = false; // the focus lands with the view
    } else if (this.hold) {
      top = this.holdStep(now, cur);
    } else if (this.scrollAnim) {
      const a = this.scrollAnim;
      const p = clamp((now - a.t0) / a.dur, 0, 1);
      top = a.from + (a.to - a.from) * easeOut(p);
      if (p >= 1) this.scrollAnim = null;
    }
    if (clampFocus) top = this.clampToFocus(top);
    if (Math.abs(top - cur) > 0.01) this.scroller.scrollTop = top;
    this.render();
    if (this.hold || this.shuffle || this.scrollAnim) this.startTicking();
  };

  /** A key-repeat event of ↑/↓: starts or continues a hold. */
  private holdRepeat(dir: 1 | -1): void {
    const now = performance.now();
    const h0 = this.hold;
    if (h0 && h0.dir === dir) {
      const iv = now - h0.lastRepeat;
      if (iv > 5 && iv < 200) h0.interval = h0.interval * 0.8 + iv * 0.2;
      h0.lastRepeat = now;
      return;
    }
    this.endShuffle(true);
    this.scrollAnim = null;
    this.hold = {
      dir,
      x: Math.floor(this.focusIndex / this.cols),
      col: this.focusIndex % this.cols,
      t0: now,
      lastFrame: 0,
      lastRepeat: now,
      interval: 33,
      offset0: null,
    };
    this.startTicking();
  }

  private holdStep(now: number, cur: number): number {
    const hd = this.hold!;
    if (performance.now() - hd.lastRepeat > Math.max(HOLD_TIMEOUT_MS, hd.interval * 4)) {
      this.endHold();
      return this.scrollAnim ? cur : this.restTop(cur);
    }
    const total = this.list?.total ?? 0;
    const lastRow = Math.max(0, Math.floor((total - 1) / this.cols));
    const dt = hd.lastFrame ? Math.min(50, now - hd.lastFrame) : 0;
    hd.lastFrame = now;
    // One row per key repeat (the keyboard's rate), then faster the longer it is held.
    const held = now - hd.t0;
    const accel = 1 + (HOLD_ACCEL_MAX - 1) * clamp((held - HOLD_ACCEL_AFTER_MS) / HOLD_ACCEL_RAMP_MS, 0, 1);
    hd.x = clamp(hd.x + (hd.dir * accel * dt) / hd.interval, 0, lastRow);
    const row = hd.dir > 0 ? Math.floor(hd.x + 1e-6) : Math.ceil(hd.x - 1e-6);
    const idx = Math.min(total - 1, row * this.cols + hd.col);
    if (idx !== this.focusIndex && idx >= 0) {
      this.focusIndex = idx;
      this.onFocusChanged();
    }
    // The view follows x continuously with the focused row centred (it is within one row
    // of x: behind it going down, ahead of it going up).
    const rowH = this.rowH();
    const view = this.scroller.clientHeight;
    const c = (view / rowH - this.tileH / rowH) / 2 + (hd.dir > 0 ? 0.5 : -0.5);
    let top = this.inner.offsetTop + (hd.x - c) * rowH;
    if (hd.offset0 === null) hd.offset0 = cur - top;
    const k = clamp(1 - held / 250, 0, 1);
    top += hd.offset0 * k * k * (3 - 2 * k);
    return clamp(top, 0, this.maxTop());
  }

  private endHold(): void {
    if (!this.hold) return;
    this.hold = null;
    clearTimeout(this.detailTimerQueued);
    this.detailTimerQueued = 0;
    this.renderDetail();
    this.loadPendingCovers();
    this.scrollToFocus(true);
  }

  private loadPendingCovers(): void {
    this.inner.querySelectorAll<HTMLImageElement>("img[data-src]").forEach((img) => {
      img.src = img.dataset.src!;
      delete img.dataset.src;
    });
  }

  // --- random song ------------------------------------------------------------------------

  /** Picks a random playable song of the current list (search, filters and sort apply). */
  async random(): Promise<void> {
    const list = this.list;
    if (!list?.loaded || list.total === 0) {
      if (list?.loaded) refuse(); // nothing to pick from (still loading: nothing yet)
      return;
    }
    const token = ++this.shuffleToken;
    this.endHold();
    // The zone stays as it is while the pages load: the grid is only entered once the
    // shuffle has a song to land on (from the search field, focusIndex is -1 until then).
    let pick: number | undefined;
    for (let tries = 0; tries < 16 && pick === undefined; tries++) {
      const i = Math.floor(Math.random() * list.total);
      if (list.total > 1 && i === this.focusIndex) continue;
      const s = await list.load(i);
      if (token !== this.shuffleToken || this.list !== list || !this.mounted) return;
      if (s?.playable) pick = i;
    }
    if (pick === undefined) {
      // Nothing playable found (e.g. a search of unplayable songs): shake the button (the
      // refusal comes after the shuffle sound: the list was searched first).
      refuse();
      this.randomBtn.classList.remove("shake");
      void this.randomBtn.offsetWidth;
      this.randomBtn.classList.add("shake");
      return;
    }
    this.endShuffle(false);
    this.zone = "grid";
    this.renderToolbar();
    this.preview.focus(null);
    this.shuffle = { target: pick, t0: performance.now(), nextHop: 0, hop: null, from: null, to: 0 };
    this.startTicking();
  }

  /** Shuffle motion: the highlight hops over tiles in view, then the view travels to the pick. */
  private shuffleStep(now: number, cur: number): number {
    const sh = this.shuffle!;
    const e = now - sh.t0;
    if (e < SHUFFLE_HOP_MS) {
      if (now >= sh.nextHop) {
        const view = this.scroller.clientHeight;
        const inView = [...this.tiles.entries()].filter(([i, el]) => {
          const y = this.rowY(i) - cur;
          return el !== sh.hop && y > -this.tileH * 0.5 && y < view - this.tileH * 0.5;
        });
        const next = inView[Math.floor(Math.random() * inView.length)]?.[1] ?? null;
        sh.hop?.classList.remove("shuffle-hop");
        next?.classList.add("shuffle-hop");
        sh.hop = next;
        sh.nextHop = now + SHUFFLE_HOP_EVERY_MS;
      }
      return cur;
    }
    if (sh.from === null) {
      sh.hop?.classList.remove("shuffle-hop");
      sh.hop = null;
      sh.from = cur;
      // Land with the pick in the middle of the view.
      const view = this.scroller.clientHeight;
      const y = this.rowY(sh.target);
      sh.to = clamp(y - (view - this.tileH) / 2, 0, this.maxTop());
    }
    const p = clamp((e - SHUFFLE_HOP_MS) / SHUFFLE_TRAVEL_MS, 0, 1);
    const top = sh.from + (sh.to - sh.from) * easeInOut(p);
    if (p >= 1) {
      this.scroller.scrollTop = top;
      this.endShuffle(true);
    }
    return top;
  }

  /** Ends the shuffle; `land`: focus the picked song now. */
  private endShuffle(land: boolean): void {
    const sh = this.shuffle;
    if (!sh) return;
    this.shuffle = null;
    sh.hop?.classList.remove("shuffle-hop");
    if (!land || !this.list) {
      // A shuffle started from the search field (nothing selected) that does not land:
      // back to the toolbar rather than a grid without a selected song.
      if (this.focusIndex < 0 && this.zone === "grid") {
        this.zone = "toolbar";
        this.renderToolbar();
      }
      return;
    }
    this.focusIndex = Math.min(sh.target, this.list.total - 1);
    this.scrollAnim = null;
    this.render();
    this.loadPendingCovers();
    const tile = this.tiles.get(this.focusIndex);
    tile?.classList.remove("landed");
    void tile?.offsetWidth;
    tile?.classList.add("landed");
    this.onFocusChanged();
  }

  // --- preview mute -----------------------------------------------------------------------

  toggleMute(): void {
    const muted = !settings.value.previewMuted;
    settings.update({ previewMuted: muted });
    this.preview.setMuted(muted, this.zone === "grid" ? this.focused() : null);
    this.renderToolbar();
    this.renderDetail();
  }

  private visibleRows(): number {
    return Math.max(1, Math.floor(this.scroller.clientHeight / (this.tileH + this.gap)));
  }

  private confirm(): void {
    const s = this.focused();
    // No song (a search without results, an empty library) or one that cannot be sung; a
    // tile whose page is still loading just does nothing yet.
    if (!s) {
      if (this.list?.loaded && this.list.total === 0) refuse();
      return;
    }
    if (!s.playable) {
      refuse();
      const tile = this.tiles.get(this.focusIndex);
      tile?.classList.remove("shake");
      void tile?.offsetWidth;
      tile?.classList.add("shake");
      this.loadDetail(s);
      return;
    }
    this.preview.stop();
    this.cb.onSing(s);
  }

  private setQuery(q: string): void {
    if (q === this.query) return;
    const hadQuery = !!this.query.trim();
    this.query = q;
    if (!this.sortChosen) {
      if (q.trim() && !hadQuery) this.sortIndex = 0;
      if (!q.trim()) this.sortIndex = 1;
    } else if (!q.trim() && this.sort().key === "relevance") this.sortIndex = 1;
    this.renderToolbar();
    clearTimeout(this.searchTimer);
    this.searchTimer = window.setTimeout(() => this.reload(), 160);
  }

  // --- filters ----------------------------------------------------------------------------

  /**
   * The filter panel's rows: duets always; the tag row only when the library has `#TAGS`;
   * "Library" (the origin: whose collection a song came from; not "Added by", which the
   * queue uses for who queued a song) only with two or more origins. "Clear filters" follows them.
   */
  private filterRows(): FilterRow[] {
    const rows: FilterRow[] = [
      {
        key: "duet",
        label: "Duets",
        choices: [
          { value: null, label: "All" },
          { value: true, label: "Only duets", short: "Duets" },
          { value: false, label: "No duets", short: "No duets" },
        ],
      },
    ];
    if (this.keywords.length) {
      rows.push({ key: "keyword", label: "Tag", choices: [{ value: null, label: "All" }, ...this.keywords.map((k) => ({ value: k.value, label: k.value, short: k.value }))] });
    }
    if (this.origins.length >= 2) {
      rows.push({
        key: "origin",
        label: "Library",
        choices: [{ value: null, label: "Everyone's" }, ...this.origins.map((o) => ({ value: o.value, label: o.value, short: `Library: ${o.value}` }))],
      });
    }
    return rows;
  }

  private filterValue(key: FilterKey): FilterValue {
    return key === "duet" ? this.duet : key === "keyword" ? this.keyword : this.origin;
  }

  /** The active filters in panel order, as the toolbar shows them ("Duets", "Christmas", "Library: Juno"). */
  activeFilters(): string[] {
    return this.filterRows().flatMap((r) => {
      const v = this.filterValue(r.key);
      return v === null ? [] : [r.choices.find((c) => c.value === v)?.short ?? String(v)];
    });
  }

  /** Whether any filter narrows the list (Esc clears them all, see handleInput). */
  private filtered(): boolean {
    return this.origin !== null || this.duet !== null || this.keyword !== null;
  }

  private setFilter(key: FilterKey, value: FilterValue): void {
    if (this.filterValue(key) === value) return;
    if (key === "duet") this.duet = value as boolean | null;
    else if (key === "keyword") this.keyword = value as string | null;
    else this.origin = value as string | null;
    clearTimeout(this.searchTimer); // a pending search is applied with it
    this.reload(); // first: the toolbar must not show the previous list's count
    this.renderToolbar();
  }

  /**
   * Ctrl+D / Ctrl+T / Ctrl+O and ←→ in the panel: the next (or previous) choice of one
   * filter, wrapping to "all". Refused when the library has nothing to filter by.
   */
  private cycleFilter(key: FilterKey, dir: 1 | -1 = 1): void {
    const row = this.filterRows().find((r) => r.key === key);
    if (!row) {
      refuse(); // no tags / fewer than two origins: nothing to choose from
      return;
    }
    const n = row.choices.length;
    const i = Math.max(0, row.choices.findIndex((c) => c.value === this.filterValue(key)));
    this.setFilter(key, row.choices[(i + dir + n) % n].value);
  }

  /** Esc on the list (no search) and "Clear filters": every filter off in one step. */
  private clearFilters(): void {
    if (!this.filtered()) return;
    this.duet = null;
    this.keyword = null;
    this.origin = null;
    clearTimeout(this.searchTimer);
    this.reload();
    this.renderToolbar();
  }

  private toggleFilters(): void {
    if (this.filterOpen) this.closeFilters();
    else {
      this.filterOpen = true;
      this.filterRow = 0;
      this.renderToolbar();
    }
  }

  private closeFilters(): void {
    if (!this.filterOpen) return;
    this.filterOpen = false;
    this.renderToolbar();
  }

  /** The panel: one row per filter (‹ choice ›) and "Clear filters". */
  private renderFilterPanel(): void {
    this.filterPanel.hidden = !this.filterOpen;
    if (!this.filterOpen) {
      this.filterPanel.replaceChildren();
      return;
    }
    const rows = this.filterRows();
    this.filterRow = clamp(this.filterRow, 0, rows.length);
    const els = rows.map((r, i) => {
      const v = this.filterValue(r.key);
      const choice = r.choices.find((c) => c.value === v) ?? r.choices[0];
      const arrow = (dir: 1 | -1) => {
        const b = h("button", { class: "arrow", tabindex: -1, "aria-label": dir < 0 ? "Previous" : "Next" }, dir < 0 ? "‹" : "›");
        b.addEventListener("click", () => {
          this.filterRow = i;
          this.cycleFilter(r.key, dir);
        });
        return b;
      };
      const row = h(
        "div",
        { class: `filter-row${i === this.filterRow ? " focused" : ""}${v !== null ? " set" : ""}`, "data-key": r.key, "data-sfx": "move" },
        h("span", "filter-row-label", r.label),
        h("span", "filter-choice", arrow(-1), h("span", "filter-value", choice.label), arrow(1)),
      );
      row.addEventListener("click", () => {
        this.filterRow = i;
        this.renderToolbar();
      });
      return row;
    });
    const clear = h("div", { class: `filter-row clear${this.filterRow === rows.length ? " focused" : ""}${this.filtered() ? "" : " disabled"}`, "data-sfx": "back" }, "Clear filters");
    clear.addEventListener("click", () => {
      this.filterRow = rows.length;
      if (this.filtered()) this.clearFilters();
      else this.renderToolbar();
    });
    this.filterPanel.replaceChildren(...els, clear);
  }

  /** Keys while the panel is open: ↑↓ rows, ←→ (or Enter) change, Esc / Ctrl+F close. */
  private filterInput(e: InputEvent): boolean | null {
    const rows = this.filterRows();
    const row = rows[this.filterRow];
    switch (e.action) {
      case "up":
        this.filterRow = Math.max(0, this.filterRow - 1);
        break;
      case "down":
        this.filterRow = Math.min(rows.length, this.filterRow + 1);
        break;
      case "left":
      case "right":
        if (row) this.cycleFilter(row.key, e.action === "left" ? -1 : 1);
        else return true; // "Clear filters" has no choices: the cursor tick stays silent
        break;
      case "confirm":
        if (row) this.cycleFilter(row.key);
        else if (this.filtered()) this.clearFilters();
        else refuse();
        break;
      case "back":
      case "filter":
        this.closeFilters();
        return true;
      case "pageUp":
      case "pageDown":
      case "home":
      case "end":
      case "backspace":
        return true; // nothing to do in the panel (the list behind it stays)
      default:
        return null; // the screen's own handling (shortcuts, typing)
    }
    this.renderToolbar();
    return true;
  }

  private cycleSort(): void {
    const hasQuery = !!this.query.trim();
    do this.sortIndex = (this.sortIndex + 1) % SORTS.length;
    while (!hasQuery && SORTS[this.sortIndex].key === "relevance");
    this.sortChosen = true;
    this.renderToolbar();
    this.reload();
  }

  private focusTool(name: ToolbarItem): void {
    this.zone = "toolbar";
    this.toolIndex = this.toolbar().indexOf(name);
    this.preview.focus(null);
    this.renderToolbar();
  }

  handleRelease(action: Action): void {
    if ((action === "up" || action === "down") && this.hold) this.endHold();
  }

  /** Enter on the toolbar's Random sounds like Ctrl+R (and a click on it). */
  inputSound(e: InputEvent): SoundName | undefined {
    return e.action === "confirm" && this.zone === "toolbar" && this.toolbar()[this.toolIndex] === "random" ? "random" : undefined;
  }

  handleInput(e: InputEvent): boolean {
    const holding = e.repeat && (e.action === "up" || e.action === "down");
    if (this.hold && !holding) this.endHold();
    // Any other input during the shuffle lands on the pick at once (and then applies).
    if (this.shuffle && e.action !== "random") this.endShuffle(true);
    if (this.filterOpen) {
      const done = this.filterInput(e);
      if (done !== null) return done;
      if (e.text !== undefined) this.closeFilters(); // typing searches the list behind it
    }
    if (e.text !== undefined) {
      if (e.text === " " && !this.query) return true;
      // Typing searches the list. In the list it stays there (the first match is selected);
      // from the toolbar it goes to the search field, which keeps the focus: the matches are
      // listed, nothing is selected or previewed until ↓ or Enter.
      if (this.zone === "toolbar" && this.toolbar()[this.toolIndex] !== "search") this.focusTool("search");
      this.setQuery(this.query + e.text);
      return true;
    }
    switch (e.action) {
      case "backspace":
        if (this.query) this.setQuery(this.query.slice(0, -1));
        return true;
      case "tab":
        this.cycleSort();
        return true;
      case "menu":
        this.cb.onSettings();
        return true;
      case "random":
        void this.random();
        return true;
      case "mute":
        this.toggleMute();
        return true;
      case "origin":
        this.cycleFilter("origin");
        return true;
      case "duet":
        this.cycleFilter("duet");
        return true;
      case "tag":
        this.cycleFilter("keyword");
        return true;
      case "filter":
        this.toggleFilters();
        return true;
      case "update":
        return this.openUpdate();
    }
    if (this.zone === "toolbar") return this.toolbarInput(e);
    if (this.focusIndex < 0) {
      // The grid without a selected song (should not happen; a guard): ↓ and Enter go onto
      // the first song as from the search field, ↑ back to the toolbar.
      switch (e.action) {
        case "down":
        case "confirm":
          this.enterGrid();
          if (this.focusIndex < 0) this.focusTool("search"); // nothing to go to (refused)
          else this.renderToolbar();
          return true;
        case "up":
          this.focusTool(this.toolbar()[this.toolIndex] ?? "search");
          return true;
      }
    }
    const c = this.cols;
    switch (e.action) {
      case "left":
        this.setFocus(this.focusIndex - 1);
        return true;
      case "right":
        this.setFocus(this.focusIndex + 1);
        return true;
      case "up":
        // Holding ↑ stops at the first row; only a fresh press goes on to the toolbar.
        if (e.repeat) this.holdRepeat(-1);
        else if (this.focusIndex < c) this.focusTool("search");
        else this.setFocus(this.focusIndex - c);
        return true;
      case "down":
        if (e.repeat) this.holdRepeat(1);
        else if (this.focusIndex + c < (this.list?.total ?? 0)) this.setFocus(this.focusIndex + c);
        else if (Math.floor(this.focusIndex / c) < Math.floor(((this.list?.total ?? 1) - 1) / c)) {
          this.setFocus((this.list?.total ?? 1) - 1); // partial last row
        }
        return true;
      case "pageUp":
        this.setFocus(this.focusIndex - c * this.visibleRows());
        return true;
      case "pageDown":
        this.setFocus(this.focusIndex + c * this.visibleRows());
        return true;
      case "home":
        this.setFocus(0);
        return true;
      case "end":
        this.setFocus((this.list?.total ?? 1) - 1);
        return true;
      case "confirm":
        this.confirm();
        return true;
      case "back":
        // One Esc clears the search; with no search, the next one clears every filter at
        // once; with nothing left to clear, Esc goes to the toolbar (the last item used
        // there; Esc or ↓ comes back to the same song).
        if (this.query) this.setQuery("");
        else if (this.filtered()) this.clearFilters();
        else this.focusTool(this.toolbar()[this.toolIndex] ?? "search");
        return true;
      default:
        return false;
    }
  }

  /**
   * From the toolbar into the list: back to the selected song, or (none) onto the first one.
   * Refused when the list is empty (nothing to go to).
   */
  private enterGrid(): void {
    const total = this.list?.loaded ? this.list.total : 0;
    if (this.focusIndex < 0) {
      if (total === 0) {
        if (this.list?.loaded) refuse();
        return;
      }
      this.focusIndex = 0;
      this.scrollToFocus(true);
    }
    this.zone = "grid";
    this.onFocusChanged();
  }

  private toolbarInput(e: InputEvent): boolean {
    switch (e.action) {
      case "left":
        this.toolIndex = Math.max(0, this.toolIndex - 1);
        break;
      case "right":
        this.toolIndex = Math.min(this.toolbar().length - 1, this.toolIndex + 1);
        break;
      case "down":
        this.enterGrid();
        break;
      case "back":
        // The search, then the filters; then back to the selected song, or (none selected)
        // to the search field.
        if (this.query) this.setQuery("");
        else if (this.filtered()) this.clearFilters();
        else if (this.focusIndex >= 0) this.enterGrid();
        else if (this.toolbar()[this.toolIndex] !== "search") this.focusTool("search");
        else refuse(); // the search field, nothing to clear or go back to
        break;
      case "confirm":
        switch (this.toolbar()[this.toolIndex]) {
          case "search":
            this.enterGrid();
            break;
          case "sort":
            this.cycleSort();
            break;
          case "filter":
            this.toggleFilters();
            break;
          case "random":
            void this.random();
            break;
          case "preview":
            this.toggleMute();
            break;
          case "mics":
            this.cb.onMics();
            break;
          case "settings":
            this.cb.onSettings();
            break;
          case "quit":
            this.cb.onQuit();
            break;
        }
        break;
      default:
        return false;
    }
    this.renderToolbar();
    return true;
  }
}

const ICONS = {
  search: '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/>',
  random: '<rect x="3.5" y="3.5" width="17" height="17" rx="3.5"/><circle cx="8.5" cy="8.5" r="1.2" fill="currentColor"/><circle cx="15.5" cy="15.5" r="1.2" fill="currentColor"/><circle cx="15.5" cy="8.5" r="1.2" fill="currentColor"/><circle cx="8.5" cy="15.5" r="1.2" fill="currentColor"/>',
  sound: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
  soundOff: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
  filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  settings: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
} as const;

/** A small line icon (stroke: currentColor). */
function icon(name: keyof typeof ICONS): HTMLElement {
  const el = h("span", "tool-icon");
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  return el;
}

/**
 * The tile's artist line with the song's tags as quiet chips after it ("Artist  Duet  Live").
 * The chips keep their room (up to 70 %) and a long artist name is cut instead; a long tag
 * set ends in an ellipsis. The line never wraps, so the tile never grows.
 */
function tileArtist(s: SongSummary): HTMLElement {
  const chips = tagChips(s, "tile-tags");
  if (!chips) return h("p", "tile-artist", artistOf(s));
  return h("p", "tile-artist has-tags", h("span", "tile-artist-name", artistOf(s)), chips);
}

/** "Juno", "Juno & Felix", "Felix, Juno & Rosa". */
function listOf(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}

/** Generated cover art: the initials as a neon sign in a colour derived from the song. */
function placeholder(s: SongSummary): HTMLElement {
  const hue = hueOf(s.artist + s.title);
  const el = h("div", "art-placeholder", h("span", {}, initials(s.artist, shownTitle(s))));
  el.style.setProperty("--h", String(hue));
  return el;
}

