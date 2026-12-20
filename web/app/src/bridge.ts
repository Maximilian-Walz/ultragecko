/** API exposed by shell/src/preload.ts (absent when the page runs in a plain browser). */

export interface SyncCheckBridge {
  log(message: string): void;
  /** Saves a screenshot of the window; returns the file path. */
  capture(name: string): Promise<string>;
  finish(result: unknown): void;
}

export interface UpdateInfo {
  /** The running version. */
  current: string;
  /** The newest release, newer than `current`. */
  latest: string;
}

export interface ShellBridge {
  /** Leaves the game (closes the window; the shell then stops the server). */
  quit(): void;
  /** Opens the native folder dialog; the chosen folder's absolute path, or null if cancelled. */
  chooseFolder?(): Promise<string | null>;
  /**
   * Asks the shell whether a newer release is out (shell/src/update-check.ts): null if not,
   * or not known (offline, any error, a dev build). Call only while the setting is on.
   */
  checkForUpdate?(): Promise<UpdateInfo | null>;
  /** Opens the releases page in the system browser. */
  openReleasePage?(): void;
  /** Present only in --sync-check mode. */
  syncCheck?: SyncCheckBridge;
}

declare global {
  interface Window {
    ultragecko?: ShellBridge;
  }
}

export const shell: ShellBridge | undefined = window.ultragecko;
