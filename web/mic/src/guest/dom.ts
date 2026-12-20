// Tiny DOM helpers for the phone page (no framework).

import { hueOf, initials } from "@ultragecko/pitch/placeholder.ts";
import { variantText } from "@ultragecko/pitch/queue.ts";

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
 * The quiet third line of a song that shares artist and title with another one ("3:12",
 * "Live · From Juno"); null for every other song. A duet's own "Duet" mark is not repeated.
 */
export function variantLine(variant: string | null | undefined, duet: boolean): HTMLElement | null {
  const text = variantText(variant, duet ? ["Duet"] : []);
  return text ? h("span", "song-variant", text) : null;
}

/** A cover image with a coloured initials placeholder underneath. */
export function cover(
  song: { id: string; title: string; artist: string; has_cover: boolean },
  url: string,
  cls = "cover",
): HTMLElement {
  const el = h("div", cls, h("span", "cover-initials", initials(song.artist, song.title)));
  el.style.setProperty("--h", String(hueOf(song.artist + song.title)));
  if (song.has_cover) {
    const img = h("img", { src: url, alt: "", loading: "lazy", decoding: "async" });
    img.addEventListener("error", () => img.remove());
    el.append(img);
  }
  return el;
}
