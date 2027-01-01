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
  showFile: (path: string) => ipcRenderer.send("library:show-file", path),
  setUpdates: (mode: string) => ipcRenderer.send("update:mode", mode),
  onUpdate: (listener: (state: unknown) => void) => void ipcRenderer.on("update:state", (_event, state: unknown) => listener(state)),
  updateSupport: (): Promise<string> => ipcRenderer.invoke("update:support"),
  setSinging: (singing: boolean) => ipcRenderer.send("update:singing", singing),
  restartToUpdate: () => ipcRenderer.send("update:restart"),
  openReleasePage: () => ipcRenderer.send("update:open"),
  syncCheck,
});
