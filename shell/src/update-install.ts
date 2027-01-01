/**
 * Downloads a release and puts it in place of the running game (see updates.ts for when).
 *
 * electron-updater does the download: it reads `latest.yml`/`latest-linux.yml` of that release,
 * fetches only the changed parts where it can, and checks the file's SHA-512 against it. The
 * files are not signed: that hash protects against damaged downloads, and HTTPS against others
 * on the network, but not against someone who can publish releases.
 *
 * Installing: on Windows the NSIS installer runs silently. An AppImage is replaced here and not
 * by electron-updater, which deletes the old file before the new one is in place (a full disk
 * would leave no game at all) and renames it (shortcuts would break).
 */
import { app } from "electron";
import type { AppUpdater } from "electron-updater";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { REPO, USER_AGENT } from "./update-check.js";
import { ownAppImage, replaceFile, startAfterExit } from "./appimage.js";
import type { Installer } from "./updates.js";

/** Starts the game again once this one has exited (app.exit comes right after). */
export function relaunch(args: string[]): void {
  const appImage = runningAppImage();
  if (appImage) startAfterExit(appImage, args);
  else app.relaunch();
}

const runningAppImage = (): string | null => (process.platform === "linux" && app.isPackaged ? ownAppImage(process.env, process.resourcesPath) : null);

/** Whether this copy of the game can update itself, or why not (the same names in web/app/src/bridge.ts). */
export function updateSupport(): "self" | "package" | "folder" | "dev" {
  if (!app.isPackaged) return "dev";
  const appImage = runningAppImage();
  if (!appImage) return process.platform === "win32" ? "self" : "package";
  try {
    accessSync(path.dirname(appImage), constants.W_OK);
    return "self";
  } catch {
    return "folder";
  }
}

/** How this copy of the game updates itself, or null if it cannot. */
export function createInstaller(args: string[], feed?: string): Installer | null {
  if (updateSupport() !== "self") return null;
  const appImage = runningAppImage();

  let updater: AppUpdater | null = null;
  let downloaded: string | null = null;
  return {
    async download(version, signal, onPercent) {
      const { CancellationToken, AppImageUpdater, NsisUpdater } = (await import("electron-updater")).default;
      signal.throwIfAborted();
      const options = {
        provider: "generic" as const,
        url: feed ?? `https://github.com/${REPO}/releases/download/v${version}`,
        // GitHub's file hosts answer one range per request.
        useMultipleRangeRequest: false,
      };
      if (!updater) {
        updater = appImage ? new AppImageUpdater(options) : new NsisUpdater(options);
        updater.autoDownload = false;
        updater.autoInstallOnAppQuit = false;
        // Instead of a random id per installation and the packager's name.
        updater.requestHeaders = { "x-user-staging-id": "none", "User-Agent": USER_AGENT };
        updater.logger = { info() {}, debug() {}, warn() {}, error: (m: unknown) => console.error("[update]", m) };
        // Failures arrive as rejections too; without a listener the event would throw.
        updater.on("error", () => {});
      }
      const found = await updater.checkForUpdates();
      if (found?.updateInfo.version !== version) throw new Error(`the release describes version ${found?.updateInfo.version ?? "?"}`);
      signal.throwIfAborted();
      const token = new CancellationToken();
      const cancel = () => token.cancel();
      const progress = (p: { percent: number }) => onPercent(p.percent);
      signal.addEventListener("abort", cancel, { once: true });
      updater.on("download-progress", progress);
      try {
        downloaded = (await updater.downloadUpdate(token))[0] ?? null;
      } finally {
        signal.removeEventListener("abort", cancel);
        updater.off("download-progress", progress);
      }
      signal.throwIfAborted();
    },

    async install(restart) {
      if (appImage) {
        try {
          if (!downloaded) throw new Error("nothing downloaded");
          await replaceFile(downloaded, appImage);
        } finally {
          // If that failed it is the old version that starts again: better than none.
          if (restart) startAfterExit(appImage, args);
        }
        return;
      }
      // Silent; the installer waits for this process to end, then starts the game if asked to.
      const started = (updater as unknown as { install(silent: boolean, run: boolean): boolean }).install(true, restart);
      if (!started && restart) relaunch(args);
    },
  };
}
