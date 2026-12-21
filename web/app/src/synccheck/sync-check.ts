/**
 * Automated video sync check (`--sync-check` in the shell, `?synccheck=1` here).
 *
 * Plays real songs from the library through the real sing screen (video, highway, lyrics)
 * and measures, per song, how the background video tracks the audio clock:
 *  - presented drift: media time of each composited video frame minus the (display) song
 *    time at that frame's expected display time (+ #VIDEOGAP); see VideoSync;
 *  - controller drift (video.currentTime vs target), playbackRate changes, hard seeks,
 *    dropped frames, frame pacing and overlay draw cost.
 * The results go to the shell, which writes report.json / report.md.
 *
 * Query parameters: songs=<id,id,…> or count=<n> (picks n songs with a playable video),
 * seconds=<measure s> (default 30), warmup=<s> (default 3), at=<s into the song> (default 40).
 */
import { api, type SongSummary } from "../api";
import { shell } from "../bridge";
import type { App } from "../main";
import type { PresentedFrame } from "../playback/video-sync";
import type { SingScreen } from "../screens/sing";
import { round, roundSummary, summarize, type Summary } from "../stats";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const LEGACY_VIDEO = /\.(avi|divx|mpe?g|mpe|m1v|m2v|vob|flv|wmv|asf|rm|rmvb)$/i;

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs: number): Promise<T | undefined> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(20);
  }
  return undefined;
}

export interface SongSyncResult {
  id: string;
  artist: string;
  title: string;
  ok: boolean;
  error?: string;
  videoSize?: string;
  videoFps?: number;
  videoGapMs?: number;
  measuredSeconds?: number;
  presentedDriftMs?: Summary;
  /** Share of presented frames with drift outside (−refresh − 4, +4) ms, i.e. off by a frame. */
  outsideIdealPct?: number;
  /** Share of presented frames with |drift| > 30 ms. */
  over30Pct?: number;
  controllerDriftMs?: Summary;
  rateChanges?: number;
  hardSeeks?: number;
  droppedFrames?: number;
  totalFrames?: number;
  frameMs?: Summary;
  framesOver25ms?: number;
  drawMs?: Summary;
  displayLeadMs?: number;
  /** Controller's display refresh estimate and whether it treats the video as cadence-locked. */
  refreshMs?: number;
  cadenceLocked?: boolean;
  /** Presented drift sampled every frame: [seconds since measuring, drift ms]. */
  trace?: number[][];
}

export async function runSyncCheck(app: App, params: URLSearchParams): Promise<void> {
  const bridge = shell?.syncCheck;
  const log = (m: string) => (bridge ? bridge.log(m) : console.log(`[sync-check] ${m}`));
  const seconds = Number(params.get("seconds") ?? 30);
  const warmup = Number(params.get("warmup") ?? 3);
  const atS = Number(params.get("at") ?? 40);
  const result: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    page: { viewport: `${innerWidth}x${innerHeight}`, devicePixelRatio, visibility: document.visibilityState },
    params: Object.fromEntries(params),
  };
  const visibility: string[] = [];
  document.addEventListener("visibilitychange", () => visibility.push(`${new Date().toISOString()} ${document.visibilityState}`));
  result.visibilityChanges = visibility;
  const songs: SongSyncResult[] = [];
  result.songs = songs;
  try {
    const picks = await pickSongs(params, log);
    for (const s of picks) {
      log(`${s.artist} – ${s.title}`);
      songs.push(await measureSong(app, s, { seconds, warmup, atS }, log));
      app.show(app.select);
      await sleep(500);
    }
  } catch (e) {
    result.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  }
  result.finishedAt = new Date().toISOString();
  if (bridge) bridge.finish(result);
  else console.log(JSON.stringify(result, null, 2));
}

async function pickSongs(params: URLSearchParams, log: (m: string) => void): Promise<SongSummary[]> {
  const ids = params.get("songs")?.split(",").filter(Boolean);
  if (ids?.length) return Promise.all(ids.map((id) => api.song(id)));
  const count = Number(params.get("count") ?? 6);
  const page = await api.songs({ has_video: true, playable: true, sort: "artist", limit: 500 });
  const step = Math.max(1, Math.floor(page.items.length / count));
  const out: SongSummary[] = [];
  for (let i = 0; i < page.items.length && out.length < count; i += step) {
    const d = await api.song(page.items[i].id);
    if (d.media.video && !LEGACY_VIDEO.test(d.media.video.declared)) out.push(page.items[i]);
    else log(`skipping ${d.artist} – ${d.title}: legacy video`);
  }
  return out;
}

async function measureSong(
  app: App,
  s: SongSummary,
  o: { seconds: number; warmup: number; atS: number },
  log: (m: string) => void,
): Promise<SongSyncResult> {
  const r: SongSyncResult = { id: s.id, artist: s.artist, title: s.title, ok: false };
  const screen: SingScreen = app.sing(s.id);
  try {
    const playing = await waitFor(() => screen.state === "playing" || screen.state === "error", 30_000);
    if (!playing || screen.state !== "playing") throw new Error(`song did not start (state ${screen.state})`);
    const bg = screen.background;
    const video = bg?.video;
    const sync = bg?.sync;
    if (!video || !sync) throw new Error(`no video (${bg?.videoProblem ?? bg?.kind})`);
    r.videoGapMs = sync.opts.videoGapMs;
    await screen.engine.complete; // the song's length is known once the whole file is decoded
    const at = Math.min(o.atS * 1000, screen.engine.durationMs - (o.seconds + o.warmup + 5) * 1000);
    await screen.engine.seek(Math.max(at, 0));
    await sleep(o.warmup * 1000);
    if (bg.kind !== "video") throw new Error(`video dropped: ${bg.videoProblem}`);

    // Measure.
    const frames: PresentedFrame[] = [];
    const frameMs: number[] = [];
    const ctl: number[] = [];
    const draw: number[] = [];
    const trace: number[][] = [];
    const prevPresented = sync.onPresentedFrame;
    const t0 = performance.now();
    sync.onPresentedFrame = (f) => {
      prevPresented?.(f);
      frames.push(f);
      trace.push([round((performance.now() - t0) / 1000, 3), round(f.driftMs, 1)]);
    };
    screen.onFrame = (_now, dt) => {
      if (dt > 0) frameMs.push(dt);
      if (Number.isFinite(sync.controllerDriftMs)) ctl.push(sync.controllerDriftMs);
      draw.push(screen.renderer?.lastDrawMs ?? NaN);
    };
    const q0 = video.getVideoPlaybackQuality();
    const nudges0 = sync.rateNudges;
    const seeks0 = sync.hardSeeks;
    await sleep(o.seconds * 1000);
    const q1 = video.getVideoPlaybackQuality();
    sync.onPresentedFrame = prevPresented;
    screen.onFrame = null;

    const refresh = summarize(frameMs).p50;
    const drift = frames.map((f) => f.driftMs);
    const fdur: number[] = [];
    for (let i = 1; i < frames.length; i++) {
      const dp = frames[i].presentedFrames - frames[i - 1].presentedFrames;
      if (dp === 1) fdur.push(frames[i].mediaTimeMs - frames[i - 1].mediaTimeMs);
    }
    r.ok = true;
    r.videoSize = `${video.videoWidth}x${video.videoHeight}`;
    r.videoFps = round(1000 / summarize(fdur).p50, 2);
    r.measuredSeconds = o.seconds;
    r.presentedDriftMs = roundSummary(summarize(drift), 1);
    r.outsideIdealPct = round((100 * drift.filter((d) => d < -refresh - 4 || d > 4).length) / Math.max(1, drift.length), 1);
    r.over30Pct = round((100 * drift.filter((d) => Math.abs(d) > 30).length) / Math.max(1, drift.length), 1);
    r.controllerDriftMs = roundSummary(summarize(ctl), 1);
    r.rateChanges = sync.rateNudges - nudges0;
    r.hardSeeks = sync.hardSeeks - seeks0;
    r.droppedFrames = q1.droppedVideoFrames - q0.droppedVideoFrames;
    r.totalFrames = q1.totalVideoFrames - q0.totalVideoFrames;
    r.frameMs = roundSummary(summarize(frameMs), 2);
    r.framesOver25ms = frameMs.filter((d) => d > 25).length;
    r.drawMs = roundSummary(summarize(draw.filter(Number.isFinite)), 2);
    r.displayLeadMs = round(screen.displayLeadMs, 1);
    r.refreshMs = round(sync.vsyncMs, 2);
    r.cadenceLocked = sync.cadenceLocked;
    r.trace = trace;
    log(
      `  ${r.videoSize} ${r.videoFps} fps: drift mean ${r.presentedDriftMs.mean} [${r.presentedDriftMs.min}, ${r.presentedDriftMs.max}], ` +
        `>30ms ${r.over30Pct}%, rate changes ${r.rateChanges}, seeks ${r.hardSeeks}, dropped ${r.droppedFrames}/${r.totalFrames}`,
    );
    if (shell?.syncCheck && (params().get("screenshots") ?? "1") !== "0") {
      await shell.syncCheck.capture(`sing-${s.id}`);
    }
  } catch (e) {
    r.error = e instanceof Error ? e.message : String(e);
    log(`  error: ${r.error}`);
  }
  return r;
}

const params = () => new URLSearchParams(location.search);
