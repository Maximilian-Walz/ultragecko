/** Finding and replacing the running AppImage (update-install.ts). No Electron imports: unit-tested. */
import { spawn } from "node:child_process";
import { chmod, copyFile, rename, rm } from "node:fs/promises";
import path from "node:path";

/**
 * The running AppImage's file, or null. APPIMAGE alone is not enough: a game installed from the
 * .deb and started out of some other AppImage (a terminal, an editor) inherits that one's.
 */
export function ownAppImage(env: NodeJS.ProcessEnv, resources: string): string | null {
  const { APPIMAGE: file, APPDIR: dir } = env;
  if (!file || !dir || !path.isAbsolute(file)) return null;
  const inside = path.relative(dir, resources);
  return inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? file : null;
}

/** Replaces `target` by `file` in one step: at any moment there is a complete game. */
export async function replaceFile(file: string, target: string): Promise<void> {
  const next = `${target}.new`;
  try {
    await copyFile(file, next);
    await chmod(next, 0o755);
    await rename(next, target);
  } catch (e) {
    await rm(next, { force: true });
    throw e;
  }
  await rm(file, { force: true });
}

/**
 * Starts the AppImage `file` once this process has ended. Electron's app.relaunch does nothing in
 * an AppImage: its helper runs from the mounted image, which goes away with the game. The new
 * game must not start earlier either: it would find this one still running and quit.
 */
export function startAfterExit(file: string, args: string[], pid = process.pid): void {
  // The inherited pipes are closed: one of them keeps the old image mounted while it is open.
  const wait = 'exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-; while kill -0 "$0" 2>/dev/null; do sleep 0.1; done; exec "$@"';
  spawn("/bin/sh", ["-c", wait, String(pid), file, ...args], { detached: true, stdio: "ignore", cwd: path.dirname(file) })
    .on("error", (e) => console.error("[shell] restarting:", e))
    .unref();
}
