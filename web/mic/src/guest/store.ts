// The latest queue view from the server's live events, shared by the tabs.
import type { QueueView } from "@ultragecko/pitch/queue.ts";
import { guestApi } from "./api.ts";

type Listener = (v: QueueView) => void;

class QueueStore {
  view: QueueView | null = null;
  connected = false;
  private listeners = new Set<Listener>();
  private connListeners = new Set<(c: boolean) => void>();

  start(): void {
    guestApi.events(
      (v) => this.set(v),
      (c) => {
        if (c === this.connected) return;
        this.connected = c;
        for (const fn of this.connListeners) fn(c);
      },
    );
  }

  /** Applies a view (from an event or a mutation's response); older revisions are ignored. */
  set(v: QueueView): void {
    if (this.view && v.revision < this.view.revision) return;
    this.view = v;
    for (const fn of this.listeners) fn(v);
  }

  /** Calls `fn` now (if a view is known) and on every change; returns an unsubscribe function. */
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    if (this.view) fn(this.view);
    return () => this.listeners.delete(fn);
  }

  /** Resolves when `pred` holds for the current view (or after `ms`). */
  waitFor(pred: (v: QueueView) => boolean, ms = 1500): Promise<void> {
    return new Promise((resolve) => {
      if (this.view && pred(this.view)) return resolve();
      const timer = setTimeout(done, ms);
      const unsub = this.subscribe((v) => pred(v) && done());
      function done() {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  }

  onConnection(fn: (c: boolean) => void): void {
    this.connListeners.add(fn);
  }

  /** Position (1-based) of a song in the queue, or 0. */
  position(songId: string): number {
    return (this.view?.entries.findIndex((e) => e.song.id === songId) ?? -1) + 1;
  }
}

export const store = new QueueStore();
