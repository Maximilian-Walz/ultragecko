/**
 * Preload (sandboxed, context-isolated). Exposes `window.ultragecko`; see web/app/src/bridge.ts
 * for the matching types.
 */
import { contextBridge, ipcRenderer } from "electron";

const syncCheck = process.argv.includes("--ug-sync-check")
  ? {
      log: (message: string) => ipcRenderer.send("synccheck:log", message),
      capture: (name: string) => ipcRenderer.invoke("synccheck:capture", name),
      finish: (result: unknown) => ipcRenderer.send("synccheck:finish", result),
    }
  : undefined;

contextBridge.exposeInMainWorld("ultragecko", {
  quit: () => ipcRenderer.send("app:quit"),
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke("library:choose-folder"),
  checkForUpdate: (): Promise<{ current: string; latest: string } | null> => ipcRenderer.invoke("update:check"),
  openReleasePage: () => ipcRenderer.send("update:open"),
  syncCheck,
});
