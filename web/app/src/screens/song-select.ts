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
 * This class holds the state and what the toolbar and keys do; its parts live in select/:
 * the grid with its scrolling and focus movement (song-grid.ts), the details panel
 * (detail-panel.ts), the toolbar (toolbar.ts), the Filter control (filters.ts), the key
 * hints and update note (hints.ts), the keys (keys.ts), the list's refreshes while the
 * library is scanned (scan-watch.ts) and the preview (preview.ts).
 */
import type { UpdateInfo } from "../bridge";
import { ApiError, type OriginCount, type SongSummary, type SortKey } from "../api";
import type { Action, InputEvent } from "../input";
import { DetailPanel } from "../select/detail-panel";
import { SongFilters } from "../select/filters";
import { SelectFooter } from "../select/hints";
import { PreviewPlayer } from "../select/preview";
import { SelectKeys } from "../select/keys";
import { ScanWatch } from "../select/scan-watch";
import { SongGrid } from "../select/song-grid";
import { SongList } from "../select/song-list";
import { focusedSong, type SelectState } from "../select/state";
import { SelectToolbar, TOOLBAR, type ToolbarItem } from "../select/toolbar";
import { settings } from "../settings";
import type { SoundName } from "../theme/sfx";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import type { Screen } from "./screen";

const SORTS: { key: SortKey; label: string; order?: "asc" | "desc" }[] = [
  { key: "relevance", label: "Best match" },
  { key: "artist", label: "Artist" },
  { key: "title", label: "Title" },
  { key: "year", label: "Year" },
  { key: "added", label: "Recently added", order: "desc" },
];

export interface SongSelectCallbacks {
  onSing(song: SongSummary): void;
  onSettings(): void;
  onMics(): void;
  onQuit(): void;
}

export class SongSelectScreen implements Screen {
  readonly el: HTMLElement;
  readonly preview = new PreviewPlayer();
  /** The list, the selected song and the zone (shared with the grid and the details). */
  private readonly state: SelectState = { list: null, focusIndex: -1, zone: "toolbar", mounted: false };
  query = "";
  sortIndex = 1;
  private sortChosen = false;
  private toolIndex = 0;
  private searchTimer = 0;
  private shuffleToken = 0;
  /** The song sung last (set when a song starts): selected when this screen is shown again. */
  private sungId: string | null = null;

  private filters = new SongFilters({
    changed: () => {
      clearTimeout(this.searchTimer); // a pending search is applied with it
      this.reload(); // first: the toolbar must not show the previous list's count
      this.renderToolbar();
    },
    render: () => this.renderToolbar(),
  });
  private detail = new DetailPanel(this.state, this.preview);
  private grid = new SongGrid(this.state, {
    focusChanged: () => this.onFocusChanged(),
    zoneChanged: () => this.renderToolbar(),
    confirm: () => this.confirm(),
    holdEnded: () => this.detail.flush(),
    rendered: () => this.updateCount(),
  });
  private scan = new ScanWatch(this.state, {
    busy: () => this.grid.holding || this.grid.shuffling,
    loadFilters: () => this.filters.load(),
    scanEnded: () => {
      this.detail.forgetDetails();
      this.filters.load();
    },
    updateCount: () => this.updateCount(),
    swapList: (old, next, oldIndex, index) => this.swapList(old, next, oldIndex, index),
  });
  private bar: SelectToolbar;
  private footer = new SelectFooter();
  private keys: SelectKeys;

  constructor(private readonly cb: SongSelectCallbacks) {
    this.bar = new SelectToolbar(this.filters, {
      search: () => this.focusTool("search"),
      clearSearch: () => this.setQuery(""),
      sort: () => this.cycleSort(),
      filter: () => {
        this.focusTool("filter");
        this.filters.toggle();
      },
      random: () => void this.random(),
      preview: () => this.toggleMute(),
      settings: () => this.cb.onSettings(),
      mics: () => this.cb.onMics(),
      quit: () => this.cb.onQuit(),
    });
    const screen = this;
    this.keys = new SelectKeys(this.state, this.grid, this.filters, {
      get query() {
        return screen.query;
      },
      get toolIndex() {
        return screen.toolIndex;
      },
      set toolIndex(i) {
        screen.toolIndex = i;
      },
      toolbar: () => this.toolbar(),
      setQuery: (q) => this.setQuery(q),
      cycleSort: () => this.cycleSort(),
      random: () => void this.random(),
      toggleMute: () => this.toggleMute(),
      focusTool: (name) => this.focusTool(name),
      confirm: () => this.confirm(),
      renderToolbar: () => this.renderToolbar(),
      openUpdate: () => this.footer.openUpdate(),
      settings: () => this.cb.onSettings(),
      mics: () => this.cb.onMics(),
      quit: () => this.cb.onQuit(),
    });
    this.el = h("div", "screen select", this.bar.el, h("main", "select-main", this.grid.el, this.detail.el), this.footer.el);
    this.preview.onState = () => this.detail.render();
    this.el.addEventListener(
      "pointerdown",
      (e) => {
        if (this.filters.open && e.target instanceof Node && !this.filters.anchor.contains(e.target)) this.filters.close();
      },
      true,
    );
  }

  // State read by the app and by tests (shell/e2e).
  get list(): SongList | null {
    return this.state.list;
  }
  get focusIndex(): number {
    return this.state.focusIndex;
  }
  get zone(): SelectState["zone"] {
    return this.state.zone;
  }
  get filterOpen(): boolean {
    return this.filters.open;
  }
  // The filters, also written by shell/e2e/smoke.mts (toolbar layout with long choices).
  get origin(): string | null {
    return this.filters.origin;
  }
  set origin(v: string | null) {
    this.filters.origin = v;
  }
  get duet(): boolean | null {
    return this.filters.duet;
  }
  set duet(v: boolean | null) {
    this.filters.duet = v;
  }
  get keyword(): string | null {
    return this.filters.keyword;
  }
  set keyword(v: string | null) {
    this.filters.keyword = v;
  }
  get origins(): OriginCount[] {
    return this.filters.origins;
  }
  set origins(v: OriginCount[]) {
    this.filters.origins = v;
  }
  get keywords(): OriginCount[] {
    return this.filters.keywords;
  }
  set keywords(v: OriginCount[]) {
    this.filters.keywords = v;
  }
  /** Fetches the filter choices again. */
  loadFilters(): void {
    this.filters.load();
  }
  get cols(): number {
    return this.grid.cols;
  }
  get tileH(): number {
    return this.grid.tileH;
  }
  get gap(): number {
    return this.grid.gap;
  }

  mount(): void {
    this.state.mounted = true;
    this.detail.forgetHighscores();
    this.grid.observe();
    this.preview.volume = settings.value.previewVolume;
    this.preview.setMuted(settings.value.previewMuted, null);
    this.filters.load();
    if (!this.state.list) {
      // A fresh start (or a new library): the search field, nothing selected.
      this.state.zone = "toolbar";
      this.toolIndex = 0;
      this.reload();
    } else {
      this.grid.measure();
      this.grid.scrollToFocus(false);
      this.preview.focus(this.state.zone === "grid" ? this.focused() : null);
      this.detail.render();
      // A scan that ran (or ended) while this screen was away: refresh when it is done.
      this.scan.check(this.state.list);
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
    const list = this.state.list;
    if (!id || !list?.loaded) return;
    void (async () => {
      const at = this.focused()?.id === id ? this.state.focusIndex : await list.indexOf(id, Math.max(0, this.state.focusIndex), 2 * 120);
      if (this.state.list !== list || !this.state.mounted || at < 0) return;
      this.grid.endShuffle(false);
      this.state.zone = "grid";
      if (at !== this.state.focusIndex) {
        this.state.focusIndex = at;
        this.grid.scrollToFocus(false);
      }
      this.onFocusChanged();
      this.renderToolbar();
    })();
  }

  unmount(): void {
    this.state.mounted = false;
    this.grid.disconnect();
    this.preview.stop();
    this.scan.stop();
    this.grid.stopMotion();
    this.filters.close();
  }

  /** Shows (or with null hides) the "Update available" note. */
  setUpdate(u: UpdateInfo | null): void {
    this.footer.setUpdate(u);
  }

  // --- data -------------------------------------------------------------------------------

  private sort() {
    return SORTS[this.sortIndex];
  }

  reload(): void {
    this.state.list?.dispose();
    const s = this.sort();
    const list = new SongList({
      q: this.query.trim() || undefined,
      sort: s.key,
      order: s.order,
      origin: this.filters.origin ?? undefined,
      duet: this.filters.duet ?? undefined,
      keyword: this.filters.keyword ?? undefined,
    });
    this.state.list = list;
    // A list fetched now is not stale: no final refresh needed for it.
    this.scan.listRequested();
    // A new list in the grid selects its first song; with the toolbar focused (typing in the
    // search field) nothing is selected until the user goes into the list.
    this.state.focusIndex = this.state.zone === "grid" ? 0 : -1;
    this.grid.stopMotion();
    this.grid.clearTiles();
    list.onChange = () => {
      if (this.state.list !== list) return;
      this.updateCount();
      this.grid.queueRender();
      this.detail.render();
    };
    void list.init().then(() => {
      if (this.state.list !== list) return;
      this.grid.measure();
      this.grid.toTop();
      this.onFocusChanged();
      this.renderHints(); // they depend on whether a song is selected
      this.scan.check(list);
      // First grid with songs (start-up milestone for shell/e2e/perf.mts).
      if (list.total > 0 && !performance.getEntriesByName("ug:grid").length) performance.mark("ug:grid");
    });
  }

  /**
   * The song folder was changed (Settings → Library): forget the list, the search, the origin
   * filter and cached details; the next mount loads the new library from the top.
   */
  resetLibrary(): void {
    this.state.list?.dispose();
    this.state.list = null;
    this.query = "";
    this.filters.reset();
    this.filters.close();
    this.state.focusIndex = -1;
    this.state.zone = "toolbar";
    this.toolIndex = 0;
    this.sungId = null;
    this.scan.reset();
    clearTimeout(this.searchTimer);
    this.detail.forgetDetails();
    this.detail.forgetHighscores();
    this.preview.stop();
    this.grid.clearTiles();
    this.renderToolbar();
  }

  /** A refreshed list (select/scan-watch.ts) in place of `old`, keeping the selected song. */
  private swapList(old: SongList, next: SongList, oldIndex: number, index: number): void {
    old.dispose();
    this.state.list = next;
    next.onChange = () => {
      if (this.state.list !== next) return;
      this.updateCount();
      this.grid.queueRender();
      this.detail.render();
    };
    const focusChanged = index !== oldIndex || old.get(oldIndex)?.id !== next.get(index)?.id;
    this.state.focusIndex = index;
    this.grid.keepRowInPlace(next.total, oldIndex, index);
    // Tiles whose index now holds another song are rebuilt now (in the same task as the
    // scroll shift, so nothing is ever drawn half-moved); the others stay.
    this.grid.render();
    this.updateCount();
    if (focusChanged) this.onFocusChanged();
    else this.detail.render();
  }

  private updateCount(): void {
    const l = this.state.list;
    if (!l) return;
    this.bar.countEl.textContent = l.loaded ? `${l.total} ${l.total === 1 ? "song" : "songs"}` : "";
    let msg = "";
    if (l.error instanceof ApiError && l.error.code === "no_library") {
      msg = "No song folder. Choose one in Settings (F10) → Library.";
    } else if (l.error) msg = `Can't load songs: ${l.error.message}`;
    else if (l.loaded && l.total === 0) {
      const filters = this.filters.filtered() ? ` with these filters (${this.filters.active().join(" · ")})` : "";
      if (this.query) msg = `No songs match “${this.query}”${filters}.`;
      else if (filters) msg = `No songs${filters}. Esc shows all songs.`;
      else if (this.scan.scanning) msg = "No songs found yet. Looking for songs in your folder…";
      else msg = "No songs in this folder. Choose your song folder in Settings (F10) → Library.";
    }
    this.grid.message.textContent = msg;
    this.grid.message.hidden = !msg;
  }

  focused(): SongSummary | null {
    return focusedSong(this.state);
  }

  /** The active filters in panel order, as the toolbar shows them ("Duets", "Christmas", "Library: Juno"). */
  activeFilters(): string[] {
    return this.filters.active();
  }

  // --- rendering --------------------------------------------------------------------------

  /** Toolbar items in order. */
  private toolbar(): ToolbarItem[] {
    return [...TOOLBAR];
  }

  private renderToolbar(): void {
    const order = this.toolbar();
    this.toolIndex = Math.min(this.toolIndex, order.length - 1);
    this.bar.renderFocus(this.state.zone === "toolbar" ? order[this.toolIndex] : null);
    this.filters.render();
    this.updateCount();
    this.bar.renderLabels(this.query, this.sort().label);
    this.renderHints();
    this.grid.queueRender();
  }

  private renderHints(): void {
    this.footer.renderHints({
      filterOpen: this.filters.open,
      zone: this.state.zone,
      tool: this.toolbar()[this.toolIndex],
      query: this.query,
      filtered: this.filters.filtered(),
      focusIndex: this.state.focusIndex,
    });
  }

  private onFocusChanged(): void {
    this.grid.queueRender();
    this.detail.update(this.grid.holding);
    const s = this.focused();
    this.preview.volume = settings.value.previewVolume;
    this.preview.focus(this.state.zone === "grid" ? s : null);
    this.detail.loadSoon(s);
  }

  /** Moves the selection to song `i` (clamped to the list), scrolling it into view (tests). */
  setFocus(i: number, animate = true): void {
    this.grid.setFocus(i, animate);
  }

  // --- actions ----------------------------------------------------------------------------

  /** Picks a random playable song of the current list (search, filters and sort apply). */
  async random(): Promise<void> {
    const list = this.state.list;
    if (!list?.loaded || list.total === 0) {
      if (list?.loaded) refuse(); // nothing to pick from (still loading: nothing yet)
      return;
    }
    const token = ++this.shuffleToken;
    this.grid.endHold();
    // The zone stays as it is while the pages load: the grid is only entered once the
    // shuffle has a song to land on (from the search field, focusIndex is -1 until then).
    let pick: number | undefined;
    for (let tries = 0; tries < 16 && pick === undefined; tries++) {
      const i = Math.floor(Math.random() * list.total);
      if (list.total > 1 && i === this.state.focusIndex) continue;
      const s = await list.load(i);
      if (token !== this.shuffleToken || this.state.list !== list || !this.state.mounted) return;
      if (s?.playable) pick = i;
    }
    if (pick === undefined) {
      // Nothing playable found (e.g. a search of unplayable songs): shake the button (the
      // refusal comes after the shuffle sound: the list was searched first).
      refuse();
      this.bar.shakeRandom();
      return;
    }
    this.grid.endShuffle(false);
    this.state.zone = "grid";
    this.renderToolbar();
    this.preview.focus(null);
    this.grid.startShuffle(pick);
  }

  /** The queue list closed: back to the selected song's preview. */
  resumePreview(): void {
    this.preview.focus(this.state.mounted && this.state.zone === "grid" ? this.focused() : null);
  }

  toggleMute(): void {
    const muted = !settings.value.previewMuted;
    settings.update({ previewMuted: muted });
    this.preview.setMuted(muted, this.state.zone === "grid" ? this.focused() : null);
    this.renderToolbar();
    this.detail.render();
  }

  private confirm(): void {
    const s = this.focused();
    // No song (a search without results, an empty library) or one that cannot be sung; a
    // tile whose page is still loading just does nothing yet.
    if (!s) {
      if (this.state.list?.loaded && this.state.list.total === 0) refuse();
      return;
    }
    if (!s.playable) {
      refuse();
      this.grid.shakeFocused();
      this.detail.load(s);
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

  private cycleSort(): void {
    const hasQuery = !!this.query.trim();
    do this.sortIndex = (this.sortIndex + 1) % SORTS.length;
    while (!hasQuery && SORTS[this.sortIndex].key === "relevance");
    this.sortChosen = true;
    this.renderToolbar();
    this.reload();
  }

  private focusTool(name: ToolbarItem): void {
    this.state.zone = "toolbar";
    this.toolIndex = this.toolbar().indexOf(name);
    this.preview.focus(null);
    this.renderToolbar();
  }

  // --- keys -------------------------------------------------------------------------------

  handleRelease(action: Action): void {
    if ((action === "up" || action === "down") && this.grid.holding) this.grid.endHold();
  }

  /** Enter on the toolbar's Random sounds like Ctrl+R (and a click on it). */
  inputSound(e: InputEvent): SoundName | undefined {
    return e.action === "confirm" && this.state.zone === "toolbar" && this.toolbar()[this.toolIndex] === "random" ? "random" : undefined;
  }

  handleInput(e: InputEvent): boolean {
    return this.keys.handleInput(e);
  }
}
