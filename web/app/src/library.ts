/**
 * The song folder: choosing one (native dialog through the shell, or a typed path in a plain
 * browser) and describing the library's state in plain words.
 */
import type { LibraryInfo } from "./api";
import { shell } from "./bridge";

/** What the chosen folder should hold, in one line. */
export const FOLDER_HINT = "A folder of UltraStar songs: one folder per song, each with its .txt file and the audio.";

/** Asks for a folder; its absolute path, or null if cancelled. */
export async function chooseFolder(current?: string | null): Promise<string | null> {
  if (shell?.chooseFolder) return shell.chooseFolder();
  // Plain browser (server without the desktop shell): type the path.
  const typed = window.prompt("Full path of your song folder:", current ?? "");
  return typed?.trim() || null;
}

/** A long path shortened from the start, keeping the end (the part people recognise). */
export function shortPath(path: string, max = 34): string {
  return path.length <= max ? path : `…${path.slice(path.length - max + 1)}`;
}

export function scanning(lib: LibraryInfo | null): boolean {
  return !!lib?.scan?.running;
}

/** "1,234 songs", or the scan's progress while it runs. */
export function songsText(lib: LibraryInfo | null): string {
  if (!lib || lib.status !== "ready") return "–";
  const n = lib.songs ?? 0;
  if (scanning(lib)) {
    const found = lib.scan?.files_found ?? 0;
    return `Scanning… ${found.toLocaleString("en")} found`;
  }
  return `${n.toLocaleString("en")} ${n === 1 ? "song" : "songs"}`;
}
