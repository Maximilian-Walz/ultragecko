// Favourite songs: kept on this phone only (local storage), with what the list shows, so
// they are there at once and need no requests to the game.
import type { GuestSong } from "@ultragecko/pitch/queue.ts";

const KEY = "ultragecko.favorites";
/** About 250 kB at most (local storage holds 5 MB). */
const MAX = 500;

function load(): GuestSong[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as GuestSong[];
    return Array.isArray(list) ? list.filter((s) => s && typeof s.id === "string" && typeof s.title === "string") : [];
  } catch {
    return [];
  }
}

let songs = load();
let ids = new Set(songs.map((s) => s.id));

/** The favourites, the one marked last first. */
export function favorites(): readonly GuestSong[] {
  return songs;
}

export function isFavorite(id: string): boolean {
  return ids.has(id);
}

/** Marks or unmarks a song; returns whether it is a favourite now. */
export function toggleFavorite(song: GuestSong): boolean {
  const on = !ids.has(song.id);
  songs = on ? [song, ...songs].slice(0, MAX) : songs.filter((s) => s.id !== song.id);
  ids = new Set(songs.map((s) => s.id));
  try {
    localStorage.setItem(KEY, JSON.stringify(songs));
  } catch {
    // No room or not allowed (private browsing): they last until the page closes.
  }
  return on;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The favourites with every word of `query` in their title or artist. */
export function searchFavorites(query: string): GuestSong[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return songs.filter((s) => {
    const text = fold(`${s.title} ${s.display_title} ${s.artist} ${s.display_artist}`);
    return words.every((w) => text.includes(w));
  });
}
