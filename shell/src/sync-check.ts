/**
 * `--sync-check`: loads the UI with `?synccheck=1…`, which plays real library songs through
 * the sing screen and measures video/audio sync (web/app/src/synccheck/sync-check.ts).
 * This side relays log lines, takes screenshots and writes report.json + report.md.
 * Replaces the spike's `--spike-report` (format matrix + synthetic clips), whose results
 * are recorded in docs/spike-shell-playback.md.
 */
import { BrowserWindow, ipcMain } from "electron";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

interface Options {
  win: BrowserWindow;
  url: string;
  reportDir: string;
  query: Record<string, string>;
}

const TIMEOUT_MS = 30 * 60 * 1000;

type Summary = { mean: number; min: number; max: number; p50: number; p95: number; maxAbs: number; meanAbs: number };
interface SongRow {
  artist: string;
  title: string;
  ok: boolean;
  error?: string;
  videoSize?: string;
  videoFps?: number;
  refreshMs?: number;
  cadenceLocked?: boolean;
  presentedDriftMs?: Summary;
  outsideIdealPct?: number;
  over30Pct?: number;
  controllerDriftMs?: Summary;
  rateChanges?: number;
  hardSeeks?: number;
  droppedFrames?: number;
  totalFrames?: number;
  frameMs?: Summary;
  framesOver25ms?: number;
  drawMs?: Summary;
}

export async function runSyncCheck(o: Options): Promise<number> {
  await mkdir(o.reportDir, { recursive: true });
  const log = (m: string) => console.log(`[sync-check ${new Date().toISOString().slice(11, 19)}] ${m}`);
  const shots: string[] = [];
  // Only the game window's own page may drive the check.
  const ours = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => e.sender === o.win.webContents;
  ipcMain.on("synccheck:log", (e, m: string) => {
    if (ours(e)) log(String(m));
  });
  ipcMain.handle("synccheck:capture", async (e, name: string) => {
    if (!ours(e)) throw new Error("not allowed");
    const img = await o.win.webContents.capturePage();
    const file = path.join(o.reportDir, `screenshot-${String(name).replace(/[^\w.-]/g, "_")}.png`);
    await writeFile(file, img.toPNG());
    shots.push(file);
    return file;
  });
  const finished = new Promise<Record<string, unknown>>((resolve, reject) => {
    const onFinish = (e: Electron.IpcMainEvent, r: Record<string, unknown>) => {
      if (!ours(e)) return;
      ipcMain.off("synccheck:finish", onFinish);
      resolve(r);
    };
    ipcMain.on("synccheck:finish", onFinish);
    setTimeout(() => reject(new Error("sync check timed out")), TIMEOUT_MS);
  });
  const url = new URL(o.url);
  for (const [k, v] of Object.entries(o.query)) url.searchParams.set(k, v);
  log(`loading ${url}`);
  await o.win.loadURL(url.toString());
  let result: Record<string, unknown>;
  try {
    result = await finished;
  } catch (e) {
    log(String(e));
    return 1;
  }
  result.screenshots = shots;
  await writeFile(path.join(o.reportDir, "report.json"), JSON.stringify(result, null, 1));
  await writeFile(path.join(o.reportDir, "report.md"), markdown(result));
  log(`wrote ${path.join(o.reportDir, "report.md")}`);
  const songs = (result.songs as SongRow[] | undefined) ?? [];
  return result.error || songs.some((s) => !s.ok) ? 1 : 0;
}

const n = (v: number | undefined, d = 1) => (v === undefined || !Number.isFinite(v) ? "–" : v.toFixed(d));

function markdown(r: Record<string, unknown>): string {
  const songs = (r.songs as SongRow[] | undefined) ?? [];
  const out = [
    `# Video sync check`,
    "",
    `Started ${String(r.startedAt)}, finished ${String(r.finishedAt)}. Page: ${JSON.stringify(r.page)}. Params: ${JSON.stringify(r.params)}.`,
    "",
    "Presented drift = media time of each composited video frame − (display song time at that frame's expected display time + #VIDEOGAP). " +
      "A frame is reported on its first display, so perfect sync lies in (−refresh interval, 0] ms. " +
      "“off-frame” = share of frames outside (−refresh − 4, +4) ms. “(cadence)”: the controller treats the video rate as an integer divisor of the display rate and tolerates a one-frame sawtooth.",
    "",
    "| song | video | presented drift ms mean [min, max] | p50 / mean abs | off-frame % | >30 ms % | ctl drift mean / max abs | rate changes | hard seeks | dropped/total | frame ms p50/p95/max | >25 ms frames | draw ms p50/p95 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const s of songs) {
    if (!s.ok) {
      out.push(`| ${s.artist} – ${s.title} | error: ${s.error ?? "?"} | | | | | | | | | | | |`);
      continue;
    }
    const d = s.presentedDriftMs!;
    out.push(
      `| ${s.artist} – ${s.title} | ${s.videoSize} @ ${n(s.videoFps, 2)} fps${s.cadenceLocked ? " (cadence)" : ""} | ${n(d.mean)} [${n(d.min)}, ${n(d.max)}] | ${n(d.p50)} / ${n(d.meanAbs)} | ${n(s.outsideIdealPct)} | ${n(s.over30Pct)} | ` +
        `${n(s.controllerDriftMs?.mean)} / ${n(s.controllerDriftMs?.maxAbs)} | ${s.rateChanges} | ${s.hardSeeks} | ${s.droppedFrames}/${s.totalFrames} | ` +
        `${n(s.frameMs?.p50, 2)}/${n(s.frameMs?.p95, 2)}/${n(s.frameMs?.max)} | ${s.framesOver25ms} | ${n(s.drawMs?.p50, 2)}/${n(s.drawMs?.p95, 2)} |`,
    );
  }
  if (r.error) out.push("", "Error:", "```", String(r.error), "```");
  const vis = r.visibilityChanges as string[] | undefined;
  if (vis?.length) out.push("", `Visibility changes: ${vis.join("; ")}`);
  return out.join("\n") + "\n";
}
