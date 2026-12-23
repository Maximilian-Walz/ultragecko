/** Song select while the server scans the library: the list follows the scan (see `check`). */
import { api } from "../api";
import { SongList } from "./song-list";
import { focusedSong, type SelectState } from "./state";

/** While the library is scanned: its status is polled this often... */
const SCAN_POLL_MS = 1000;
/** ...and the list refreshed (in place, keeping the focused song) at most this often. */
const SCAN_REFRESH_MS = 4000;

export interface ScanHost {
  /** A key is held or a random song picked: a refresh waits (it would move the focus). */
  busy(): boolean;
  /** Origins appear as the first scan indexes songs: the filter choices again. */
  loadFilters(): void;
  /** The scan ended: cached details may be stale, the filter choices may have changed. */
  scanEnded(): void;
  /** The count and the empty-list message (they depend on `scanning`). */
  updateCount(): void;
  /** Puts the refreshed list in place of `old`, the selection moving from `oldIndex` to `index`. */
  swapList(old: SongList, next: SongList, oldIndex: number, index: number): void;
}

export class ScanWatch {
  private scanTimer = 0;
  /** A scan was seen running: when it ends, the list is fetched once more (it may be stale). */
  private sawScan = false;
  /** The library is being scanned (for the empty-list message). */
  scanning = true;
  /** When the current list was requested (ms), and the scan (start) it was last refreshed for. */
  private listAt = 0;
  private refreshedFor: number | null = null;
  /** An in-place refresh (refresh()) is in flight. */
  private refreshing = false;
  /** The scan ended and its final refresh is not swapped in yet. */
  private finalRefresh = false;

  constructor(
    private readonly state: SelectState,
    private readonly host: ScanHost,
  ) {}

  /** A new list was requested (by the user): it is not stale, no final refresh needed for it. */
  listRequested(): void {
    this.listAt = Date.now();
    this.finalRefresh = false;
  }

  /** A new library: forget the scans seen. */
  reset(): void {
    this.sawScan = false;
    this.finalRefresh = false;
    this.refreshedFor = null;
    clearTimeout(this.scanTimer);
  }

  stop(): void {
    clearTimeout(this.scanTimer);
  }

  /**
   * While the server is scanning (every start rescans), poll its status and refresh the
   * list in place now and then; when the scan ends, refresh once more. Refreshes keep the
   * focused song, the view and the toolbar focus (they never jump to the first song).
   */
  check(list: SongList): void {
    clearTimeout(this.scanTimer);
    void api
      .scan()
      .then((st) => {
        if (this.state.list !== list || !this.state.mounted) return;
        // Origins appear as the first scan indexes songs.
        if (st.running) this.host.loadFilters();
        // A scan that finished after (or about when) this list was requested: the last
        // songs may be missing from it (started_at has whole seconds, hence the margin).
        const endedMs = st.started_at && st.last ? st.started_at * 1000 + st.last.duration_ms : 0;
        const missed = !st.running && endedMs > 0 && this.refreshedFor !== st.started_at && endedMs + 1500 >= this.listAt;
        if (this.scanning !== st.running) {
          this.scanning = st.running;
          this.host.updateCount();
        }
        if (st.running) {
          this.sawScan = true;
          // One poll chain only (a refresh and a reload may both have asked).
          clearTimeout(this.scanTimer);
          this.scanTimer = window.setTimeout(() => {
            if (this.state.list !== list || !this.state.mounted) return;
            // An empty grid fills as soon as songs appear; a browsed one is refreshed less often.
            const every = list.total === 0 ? SCAN_POLL_MS : SCAN_REFRESH_MS;
            if (Date.now() - this.listAt >= every && !this.host.busy()) this.refresh();
            else this.check(list);
          }, SCAN_POLL_MS);
        } else if (this.sawScan || missed || this.finalRefresh) {
          // The scan ended: one more refresh (retried until it is swapped in).
          if (!this.finalRefresh) {
            this.refreshedFor = st.started_at ?? null;
            this.host.scanEnded();
          }
          this.sawScan = false;
          this.finalRefresh = true;
          if (this.host.busy()) {
            clearTimeout(this.scanTimer);
            this.scanTimer = window.setTimeout(() => this.check(list), SCAN_POLL_MS);
          } else this.refresh();
        }
      })
      .catch((e: unknown) => {
        console.warn("scan status", e);
        // Try again later (a server restart, a busy machine): do not stop polling for good.
        if (this.state.list === list && this.state.mounted) {
          clearTimeout(this.scanTimer);
          this.scanTimer = window.setTimeout(() => this.check(list), 5 * SCAN_POLL_MS);
        }
      });
    this.host.updateCount();
  }

  /**
   * Fetches the current query again and swaps it in place: the focused song stays focused
   * (found by id near its old index) and stays where it was on screen; the zone (grid or
   * toolbar/search) is untouched. A user action that replaces the list meanwhile wins.
   */
  private refresh(): void {
    const old = this.state.list;
    if (!old || this.refreshing) return;
    const focusedId = focusedSong(this.state)?.id ?? null;
    const oldIndex = this.state.focusIndex;
    const next = new SongList(old.query);
    this.refreshing = true;
    this.listAt = Date.now();
    const done = (swapped: boolean) => {
      this.refreshing = false;
      if (swapped) this.finalRefresh = false;
      else next.dispose();
      const list = this.state.list;
      if (!list || !this.state.mounted) return;
      // Not swapped (the user moved meanwhile): try again a little later.
      clearTimeout(this.scanTimer);
      if (swapped) this.check(list);
      else this.scanTimer = window.setTimeout(() => this.check(list), SCAN_POLL_MS);
    };
    void (async () => {
      await next.init();
      if (this.state.list !== old || next.error) return done(false);
      let index = Math.min(oldIndex, Math.max(0, next.total - 1));
      if (focusedId) {
        const found = await next.indexOf(focusedId, oldIndex);
        if (this.state.list !== old) return done(false);
        if (found >= 0) index = found;
      }
      // The user moved meanwhile (or is holding a key / shuffling): try again next time.
      if (this.state.focusIndex !== oldIndex || this.host.busy()) return done(false);
      this.host.swapList(old, next, oldIndex, index);
      done(true);
    })();
  }
}
