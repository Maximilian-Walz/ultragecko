/**
 * Sing screen background: the song's video, slaved to the clock, or a still image.
 *
 * Fallback order: video -> #BACKGROUND image -> cover -> plain backdrop. The video is
 * dropped when
 *  - its container is one Chromium cannot demux (AVI, MPEG-PS, FLV, WMV; see
 *    docs/spike-shell-playback.md), decided up front from the file extension;
 *  - the element reports an error (demuxer/decoder failure);
 *  - it never presents a frame within a few seconds of playing (e.g. HEVC, where
 *    Chromium plays the audio track with zero video frames instead of failing).
 */
import type { SongDetail } from "../api";
import type { SongClock } from "../playback/audio-engine";
import { VideoSync } from "../playback/video-sync";

const UNSUPPORTED_VIDEO = /\.(avi|divx|mpe?g|mpe|m1v|m2v|vob|flv|wmv|asf|rm|rmvb)$/i;
const FIRST_FRAME_TIMEOUT_MS = 4000;

export type BackgroundKind = "video" | "background" | "cover" | "none";

export class Background {
  readonly el: HTMLElement;
  video: HTMLVideoElement | null = null;
  sync: VideoSync | null = null;
  kind: BackgroundKind = "none";
  /** Why the video is not shown (null if it is, or the song has none). */
  videoProblem: string | null = null;
  onChange: (() => void) | null = null;

  private img: HTMLImageElement | null = null;
  private sawFrame = false;
  private waitedMs = 0;
  private lastPlayingAt = 0;
  private disposed = false;

  constructor(
    private readonly song: SongDetail,
    private readonly clock: SongClock,
  ) {
    this.el = document.createElement("div");
    this.el.className = "sing-bg";
    const video = song.media.video;
    if (video?.available && video.url) {
      if (UNSUPPORTED_VIDEO.test(video.declared)) {
        const ext = video.declared.split(".").pop()?.toUpperCase();
        this.videoProblem = `${ext} video can't be played; showing a still image instead`;
        this.showImage();
      } else {
        this.showVideo(video.url);
      }
    } else {
      this.showImage();
    }
  }

  private showVideo(url: string): void {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.disablePictureInPicture = true;
    v.src = url;
    v.addEventListener("error", () => {
      const err = v.error;
      this.fallBack(`video failed to load${err?.message ? ` (${err.message})` : ""}; showing a still image instead`);
    });
    this.el.append(v);
    this.video = v;
    this.kind = "video";
    this.sync = new VideoSync(v, this.clock, { videoGapMs: this.song.chart.video_gap_ms ?? 0 });
    const onFrame = () => {
      if (this.disposed || this.video !== v) return;
      this.sawFrame = true;
    };
    v.requestVideoFrameCallback(onFrame);
  }

  private fallBack(reason: string): void {
    if (this.disposed || this.kind !== "video") return;
    this.videoProblem = reason;
    this.disposeVideo();
    this.showImage();
    this.onChange?.();
  }

  private showImage(): void {
    const m = this.song.media;
    const candidates: [BackgroundKind, string | null | undefined][] = [
      ["background", m.background?.available ? m.background.url : null],
      ["cover", m.cover?.available ? m.cover.url : null],
    ];
    const pick = candidates.find(([, url]) => url);
    if (!pick) {
      this.kind = "none";
      return;
    }
    const [kind, url] = pick;
    const img = document.createElement("img");
    img.decoding = "async";
    img.alt = "";
    img.src = url!;
    img.className = kind === "cover" ? "cover-bg" : "";
    img.addEventListener("error", () => {
      img.remove();
      if (kind === "background" && m.cover?.available && m.cover.url && this.img === img) {
        this.img = null;
        this.kind = "none";
        // Try the cover next.
        const cover = document.createElement("img");
        cover.src = m.cover.url;
        cover.className = "cover-bg";
        this.el.append(cover);
        this.img = cover;
        this.kind = "cover";
      }
    });
    this.el.append(img);
    this.img = img;
    this.kind = kind;
  }

  /** Per animation frame. */
  update(now: number): void {
    if (!this.sync || !this.video) return;
    this.sync.update(now);
    // Count only time the song is actually playing (pauses and loading do not count).
    if (this.clock.playing && !this.sawFrame) {
      if (this.lastPlayingAt) this.waitedMs += Math.min(100, now - this.lastPlayingAt);
      this.lastPlayingAt = now;
      if (this.waitedMs > FIRST_FRAME_TIMEOUT_MS) {
        this.fallBack("the video shows no picture (unsupported codec?); showing a still image instead");
      }
    } else {
      this.lastPlayingAt = 0;
    }
  }

  private disposeVideo(): void {
    this.sync?.dispose();
    this.sync = null;
    if (this.video) {
      this.video.removeAttribute("src");
      this.video.load();
      this.video.remove();
      this.video = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.disposeVideo();
    this.img?.remove();
  }
}
