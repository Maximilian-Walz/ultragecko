/**
 * Song select's keys (`Action`s): typing searches, shortcuts work everywhere, and the arrows
 * move in the toolbar, the open filter panel or the grid. What the keys do is the screen's
 * (screens/song-select.ts, through `KeysHost`), the grid's and the filters'.
 */
import type { InputEvent } from "../input";
import { refuse } from "../theme/ui-sounds";
import type { SongFilters } from "./filters";
import type { SongGrid } from "./song-grid";
import type { SelectState } from "./state";
import type { ToolbarItem } from "./toolbar";

/** The screen's part in its keys. */
export interface KeysHost {
  readonly query: string;
  /** The focused toolbar item's index. */
  toolIndex: number;
  /** Toolbar items in order. */
  toolbar(): ToolbarItem[];
  setQuery(q: string): void;
  cycleSort(): void;
  random(): void;
  toggleMute(): void;
  focusTool(name: ToolbarItem): void;
  /** Enter on the selected song: sing it (refused when it cannot be sung). */
  confirm(): void;
  renderToolbar(): void;
  /** Ctrl+U: the update note's releases page. */
  openUpdate(): boolean;
  settings(): void;
  mics(): void;
  quit(): void;
}

export class SelectKeys {
  constructor(
    private readonly state: SelectState,
    private readonly grid: SongGrid,
    private readonly filters: SongFilters,
    private readonly host: KeysHost,
  ) {}

  handleInput(e: InputEvent): boolean {
    const host = this.host;
    const holding = e.repeat && (e.action === "up" || e.action === "down");
    if (this.grid.holding && !holding) this.grid.endHold();
    // Any other input during the shuffle lands on the pick at once (and then applies).
    if (this.grid.shuffling && e.action !== "random") this.grid.endShuffle(true);
    if (this.filters.open) {
      const done = this.filters.input(e);
      if (done !== null) return done;
      if (e.text !== undefined) this.filters.close(); // typing searches the list behind it
    }
    if (e.text !== undefined) {
      if (e.text === " " && !host.query) return true;
      // Typing searches the list. In the list it stays there (the first match is selected);
      // from the toolbar it goes to the search field, which keeps the focus: the matches are
      // listed, nothing is selected or previewed until ↓ or Enter.
      if (this.state.zone === "toolbar" && host.toolbar()[host.toolIndex] !== "search") host.focusTool("search");
      host.setQuery(host.query + e.text);
      return true;
    }
    switch (e.action) {
      case "backspace":
        if (host.query) host.setQuery(host.query.slice(0, -1));
        return true;
      case "tab":
        host.cycleSort();
        return true;
      case "menu":
        host.settings();
        return true;
      case "random":
        host.random();
        return true;
      case "mute":
        host.toggleMute();
        return true;
      case "origin":
        this.filters.cycle("origin");
        return true;
      case "duet":
        this.filters.cycle("duet");
        return true;
      case "tag":
        this.filters.cycle("keyword");
        return true;
      case "filter":
        this.filters.toggle();
        return true;
      case "update":
        return host.openUpdate();
    }
    if (this.state.zone === "toolbar") return this.toolbarInput(e);
    if (this.state.focusIndex < 0) {
      // The grid without a selected song (should not happen; a guard): ↓ and Enter go onto
      // the first song as from the search field, ↑ back to the toolbar.
      switch (e.action) {
        case "down":
        case "confirm":
          this.grid.enter();
          if (this.state.focusIndex < 0) host.focusTool("search"); // nothing to go to (refused)
          else host.renderToolbar();
          return true;
        case "up":
          host.focusTool(host.toolbar()[host.toolIndex] ?? "search");
          return true;
      }
    }
    const grid = this.grid;
    const s = this.state;
    const c = grid.cols;
    switch (e.action) {
      case "left":
        grid.setFocus(s.focusIndex - 1);
        return true;
      case "right":
        grid.setFocus(s.focusIndex + 1);
        return true;
      case "up":
        // Holding ↑ stops at the first row; only a fresh press goes on to the toolbar.
        if (e.repeat) grid.holdRepeat(-1);
        else if (s.focusIndex < c) host.focusTool("search");
        else grid.setFocus(s.focusIndex - c);
        return true;
      case "down":
        if (e.repeat) grid.holdRepeat(1);
        else if (s.focusIndex + c < (s.list?.total ?? 0)) grid.setFocus(s.focusIndex + c);
        else if (Math.floor(s.focusIndex / c) < Math.floor(((s.list?.total ?? 1) - 1) / c)) {
          grid.setFocus((s.list?.total ?? 1) - 1); // partial last row
        }
        return true;
      case "pageUp":
        grid.setFocus(s.focusIndex - c * grid.visibleRows());
        return true;
      case "pageDown":
        grid.setFocus(s.focusIndex + c * grid.visibleRows());
        return true;
      case "home":
        grid.setFocus(0);
        return true;
      case "end":
        grid.setFocus((s.list?.total ?? 1) - 1);
        return true;
      case "confirm":
        host.confirm();
        return true;
      case "back":
        // One Esc clears the search; with no search, the next one clears every filter at
        // once; with nothing left to clear, Esc goes to the toolbar (the last item used
        // there; Esc or ↓ comes back to the same song).
        if (host.query) host.setQuery("");
        else if (this.filters.filtered()) this.filters.clear();
        else host.focusTool(host.toolbar()[host.toolIndex] ?? "search");
        return true;
      default:
        return false;
    }
  }

  private toolbarInput(e: InputEvent): boolean {
    const host = this.host;
    switch (e.action) {
      case "left":
        host.toolIndex = Math.max(0, host.toolIndex - 1);
        break;
      case "right":
        host.toolIndex = Math.min(host.toolbar().length - 1, host.toolIndex + 1);
        break;
      case "down":
        this.grid.enter();
        break;
      case "back":
        // The search, then the filters; then back to the selected song, or (none selected)
        // to the search field.
        if (host.query) host.setQuery("");
        else if (this.filters.filtered()) this.filters.clear();
        else if (this.state.focusIndex >= 0) this.grid.enter();
        else if (host.toolbar()[host.toolIndex] !== "search") host.focusTool("search");
        else refuse(); // the search field, nothing to clear or go back to
        break;
      case "confirm":
        switch (host.toolbar()[host.toolIndex]) {
          case "search":
            this.grid.enter();
            break;
          case "sort":
            host.cycleSort();
            break;
          case "filter":
            this.filters.toggle();
            break;
          case "random":
            host.random();
            break;
          case "preview":
            host.toggleMute();
            break;
          case "mics":
            host.mics();
            break;
          case "settings":
            host.settings();
            break;
          case "quit":
            host.quit();
            break;
        }
        break;
      default:
        return false;
    }
    host.renderToolbar();
    return true;
  }
}
