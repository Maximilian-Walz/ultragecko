/**
 * Lazily paged view of a song query. The grid asks for index ranges; pages are fetched on
 * demand (and cached) so the list stays cheap for libraries with many thousands of songs.
 */
import { api, ApiError, type SongQuery, type SongSummary } from "../api";

const PAGE = 120;

export class SongList {
  total = 0;
  loaded = false;
  error: ApiError | Error | null = null;
  onChange: (() => void) | null = null;

  private pages = new Map<number, SongSummary[] | Promise<void>>();
  private abort = new AbortController();
  private generation = 0;

  constructor(readonly query: SongQuery) {}

  /** Loads the first page (and the total). */
  async init(): Promise<void> {
    await this.fetchPage(0);
    this.loaded = true;
    this.onChange?.();
  }

  get(i: number): SongSummary | undefined {
    const page = this.pages.get(Math.floor(i / PAGE));
    return Array.isArray(page) ? page[i % PAGE] : undefined;
  }

  /** The song at `i`, fetching its page if needed (undefined: out of range or failed). */
  async load(i: number): Promise<SongSummary | undefined> {
    if (i < 0 || i >= this.total) return undefined;
    const p = Math.floor(i / PAGE);
    const page = this.pages.get(p);
    if (page instanceof Promise) await page;
    else if (!page) await this.fetchPage(p);
    return this.get(i);
  }

  /**
   * Index of the song `id` within `span` songs of `near` (fetching those pages), -1 if it is
   * not there. Used to keep the focused song when the list is refreshed during a scan.
   */
  async indexOf(id: string, near: number, span = PAGE): Promise<number> {
    const from = Math.max(0, near - span);
    const to = Math.min(this.total, near + span + 1);
    const pages: Promise<unknown>[] = [];
    for (let p = Math.floor(from / PAGE); p <= Math.floor((to - 1) / PAGE); p++) pages.push(this.load(p * PAGE));
    await Promise.all(pages);
    // Nearest first: the song rarely moves far between two refreshes.
    for (let d = 0; near - d >= from || near + d < to; d++) {
      if (this.get(near + d)?.id === id) return near + d;
      if (d > 0 && this.get(near - d)?.id === id) return near - d;
    }
    return -1;
  }

  /** Makes sure the songs in [from, to) are (being) fetched. */
  ensure(from: number, to: number): void {
    const last = Math.min(to, this.total) - 1;
    for (let p = Math.floor(Math.max(0, from) / PAGE); p <= Math.floor(last / PAGE); p++) {
      if (!this.pages.has(p)) void this.fetchPage(p).then(() => this.onChange?.());
    }
  }

  dispose(): void {
    this.generation++;
    this.abort.abort();
    this.onChange = null;
  }

  private fetchPage(p: number): Promise<void> {
    const gen = this.generation;
    const promise = api
      .songs({ ...this.query, limit: PAGE, offset: p * PAGE }, this.abort.signal)
      .then((page) => {
        if (gen !== this.generation) return;
        this.total = page.total;
        this.pages.set(p, page.items);
        this.error = null;
      })
      .catch((e: unknown) => {
        if (gen !== this.generation || this.abort.signal.aborted) return;
        this.pages.delete(p);
        this.error = e instanceof Error ? e : new Error(String(e));
      });
    this.pages.set(p, promise);
    return promise;
  }
}
