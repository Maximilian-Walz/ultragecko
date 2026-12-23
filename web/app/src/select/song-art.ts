/** Pieces of a song's look on song select, shared by the grid's tiles and the details. */
import type { SongSummary } from "../api";
import { artistOf, shownTitle } from "@ultragecko/pitch/queue.ts";
import { tagChips } from "../ui/tags";
import { h, hueOf, initials } from "../ui/dom";

/**
 * The tile's artist line with the song's tags as quiet chips after it ("Artist  Duet  Live").
 * The chips keep their room (up to 70 %) and a long artist name is cut instead; a long tag
 * set ends in an ellipsis. The line never wraps, so the tile never grows.
 */
export function tileArtist(s: SongSummary): HTMLElement {
  const chips = tagChips(s, "tile-tags");
  if (!chips) return h("p", "tile-artist", artistOf(s));
  return h("p", "tile-artist has-tags", h("span", "tile-artist-name", artistOf(s)), chips);
}

/** "Juno", "Juno & Felix", "Felix, Juno & Rosa". */
export function listOf(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}

/** Generated cover art: the initials as a neon sign in a colour derived from the song. */
export function placeholder(s: SongSummary): HTMLElement {
  const hue = hueOf(s.artist + s.title);
  const el = h("div", "art-placeholder", h("span", {}, initials(s.artist, shownTitle(s))));
  el.style.setProperty("--h", String(hue));
  return el;
}
