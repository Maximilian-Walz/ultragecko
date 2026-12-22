// Tiny DOM helpers for the phone page (no framework).

import { hueOf, initials } from "@ultragecko/pitch/placeholder.ts";
import { artistOf, shownTitle, type Tagged } from "@ultragecko/pitch/queue.ts";

type Props = Record<string, string | number | boolean | undefined | null | EventListener>;
type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props | string = {},
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (typeof props === "string") el.className = props;
  else
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = String(v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function formatLength(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * A song's tags ("Duet", "Live", "Spanish", "3:12") as small quiet chips in one row that never
 * wraps (guest.css `.tags`); null for a song without tags.
 */
export function tagChips(s: Tagged, cls = ""): HTMLElement | null {
  const tags = s.tags ?? [];
  if (!tags.length) return null;
  return h(
    "span",
    { class: `tags ${cls}`.trim(), title: tags.map((t) => t.text).join(" · ") },
    tags.map((t) => h("span", { class: "tag", "data-kind": t.kind }, t.text)),
  );
}

/** The artist line: the artist, then the tags as quiet chips. */
export function artistLine(s: Tagged): HTMLElement {
  return h("span", "song-artist", h("span", "song-artist-name", artistOf(s)), tagChips(s));
}

/** A cover image with a coloured initials placeholder underneath. */
export function cover(
  song: { id: string; title: string; display_title?: string | null; artist: string; has_cover: boolean },
  url: string,
  cls = "cover",
): HTMLElement {
  const el = h("div", cls, h("span", "cover-initials", initials(song.artist, shownTitle(song))));
  el.style.setProperty("--h", String(hueOf(song.artist + song.title)));
  if (song.has_cover) {
    const img = h("img", { src: url, alt: "", loading: "lazy", decoding: "async" });
    img.addEventListener("error", () => img.remove());
    el.append(img);
  }
  return el;
}
