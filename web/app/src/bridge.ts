/** API exposed by shell/src/preload.ts (absent when the page runs in a plain browser). */

import type { UpdateMode } from "./settings";

export interface SyncCheckBridge {
  log(message: string): void;
  /** Saves a screenshot of the window; returns the file path. */
  capture(name: string): Promise<string>;
  finish(result: unknown): void;
}

/** A newer release and how far it is (shell/src/updates.ts). */
export interface UpdateState {
  state: "available" | "downloading" | "ready";
  /** The new version. */
  latest: string;
  /** Downloaded so far, 0–100 (state "downloading"). */
  percent?: number;
}

/**
 * Whether this copy of the game can replace itself with a newer one (shell/src/update-install.ts):
 * `package` (.deb), `folder` (an AppImage in a folder we cannot write) and `dev` cannot.
 */
export type UpdateSupport = "self" | "package" | "folder" | "dev";

export interface ShellBridge {
  /** Leaves the game (closes the window; the shell then stops the server). */
  quit(): void;
  /** Opens the native folder dialog; the chosen folder's absolute path, or null if cancelled. */
  chooseFolder?(): Promise<string | null>;
  /** Shows a file in the file manager. */
  showFile?(path: string): void;
  /**
   * Settings → Updates, at start and after every change. Unless it is "off" the shell looks
   * for a newer release once per start (shell/src/updates.ts) and answers through onUpdate.
   */
  setUpdates?(mode: UpdateMode): void;
  /** Called with every change; null: no newer release, or not known (offline, a dev build). */
  onUpdate?(listener: (state: UpdateState | null) => void): void;
  updateSupport?(): Promise<UpdateSupport>;
  /** Nothing is downloaded while somebody sings. */
  setSinging?(singing: boolean): void;
  /** Quits, installs the update that is ready and starts the game again. */
  restartToUpdate?(): void;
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
