import type { SongSummary } from "../api";
import type { SongList } from "./song-list";

/** Where the keyboard is on song select: the cover grid or the toolbar (search and buttons). */
export type SelectZone = "grid" | "toolbar";

/**
 * The song select state its parts share (screens/song-select.ts owns it, the grid and the
 * details read and move it): the list, the selected song and where the keyboard is.
 */
export interface SelectState {
  list: SongList | null;
  /** The selected song's index in the list; -1: none (search focused, nothing previews). */
  focusIndex: number;
  zone: SelectZone;
  /** The screen is shown. */
  mounted: boolean;
}

/** The selected song (null: none, or its page is still loading). */
export function focusedSong(s: SelectState): SongSummary | null {
  return s.list?.get(s.focusIndex) ?? null;
}
