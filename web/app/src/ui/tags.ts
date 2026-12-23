/**
 * Song tags as small quiet chips after the artist line (the key-cap look: borderless, dim;
 * styles/song-select.css `.tags`). A song without tags gets nothing. The server decides the
 * tags (docs/library-api.md, "Tags"); the UI only shows them.
 */
import { type Tagged } from "@ultragecko/pitch/queue.ts";
import { h } from "./dom";

/** The tags of `s` as chips in one non-wrapping row (`cls` places it), or null without tags. */
export function tagChips(s: Tagged, cls: string): HTMLElement | null {
  const tags = s.tags ?? [];
  if (!tags.length) return null;
  return h(
    "span",
    { class: `tags ${cls}`, title: tags.map((t) => t.text).join(" · ") },
    tags.map((t) => h("span", { class: "tag", "data-kind": t.kind }, t.text)),
  );
}
