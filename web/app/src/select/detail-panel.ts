/**
 * Song select's details panel for the selected song: cover, title, artist, facts, tags,
 * whether it can be sung (and the preview's state), and its best three scores. Song details
 * (with the full chart: the video's declared file) and highscores are fetched on demand and
 * cached. With nothing selected (the search field at start) it says how to find a song.
 */
import { api, unplayableReason, type Highscore, type SongDetail, type SongSummary } from "../api";
import { artistOf, shownTitle } from "@ultragecko/pitch/queue.ts";
import { tagChips } from "../ui/tags";
import { formatTime, h } from "../ui/dom";
import { key } from "../ui/keys";
import { icon } from "./icons";
import type { PreviewPlayer } from "./preview";
import { listOf, placeholder } from "./song-art";
import { focusedSong, type SelectState } from "./state";
import { strictnessLabel } from "../settings";

const LEGACY_VIDEO = /\.(avi|divx|mpe?g|mpe|m1v|m2v|vob|flv|wmv|asf|rm|rmvb)$/i;
/** Song details kept for the panel (each holds a full chart). */
const DETAIL_CACHE_MAX = 50;

export class DetailPanel {
  readonly el = h("aside", "detail");
  private detailCache = new Map<string, SongDetail | Promise<SongDetail | null>>();
  private highscoreCache = new Map<string, Highscore[] | "loading">();
  private detailTimer = 0;
  private detailTimerQueued = 0;

  constructor(
    private readonly state: SelectState,
    private readonly preview: PreviewPlayer,
  ) {}

  /** Song details may be stale (a scan ended). */
  forgetDetails(): void {
    this.detailCache.clear();
  }

  /** Scores may have changed (song select is shown again). */
  forgetHighscores(): void {
    this.highscoreCache.clear();
  }

  /** The selection moved: drawn now, or while a key is held a few times a second. */
  update(holding: boolean): void {
    // Holding a key passes ~30-75 songs a second: refresh the details a few times a second.
    if (holding) {
      if (!this.detailTimerQueued) {
        this.detailTimerQueued = window.setTimeout(() => {
          this.detailTimerQueued = 0;
          this.render();
        }, 120);
      }
    } else this.render();
  }

  /** A held key was released: the details of where it stopped, now. */
  flush(): void {
    clearTimeout(this.detailTimerQueued);
    this.detailTimerQueued = 0;
    this.render();
  }

  /** Fetches the details and scores of `s` once the selection rests on it a moment. */
  loadSoon(s: SongSummary | null): void {
    clearTimeout(this.detailTimer);
    if (s) this.detailTimer = window.setTimeout(() => this.load(s), 150);
  }

  render(): void {
    const s = focusedSong(this.state);
    if (!s) {
      // Nothing selected (the search field at start): how to find a song.
      const list = this.state.list;
      const idle = this.state.focusIndex < 0 && !!list?.loaded && !list.error;
      this.el.replaceChildren(
        ...(idle
          ? [
              h("div", "detail-art detail-idle-art", icon("search")),
              h("h2", "detail-title", "Pick a song"),
              h("p", "detail-idle-text", list.total > 0 ? "Type to search, or press ↓ to browse." : "Type to search."),
              h("p", "detail-meta", ...key("Ctrl R", "Random song", "random")),
            ]
          : []),
      );
      return;
    }
    const cached = this.detailCache.get(s.id);
    const detail = cached && !(cached instanceof Promise) ? cached : null;
    const art = h("div", "detail-art", placeholder(s));
    if (s.has_cover) {
      const img = h("img", { alt: "", decoding: "async" });
      img.addEventListener("load", () => art.classList.add("has-img"));
      img.src = api.coverUrl(s, Math.min(this.el.clientWidth || 512, window.innerHeight * 0.5));
      art.append(img);
    }
    const chips: HTMLElement[] = [];
    const video = detail?.media.video;
    if (s.has_video) {
      const legacy = video && LEGACY_VIDEO.test(video.declared);
      chips.push(h("span", legacy ? "chip warn" : "chip", legacy ? "Video: unsupported format" : "Video"));
    }
    for (const g of s.genres.slice(0, 2)) chips.push(h("span", "chip subtle", g));
    const length = s.notes_end_ms ? formatTime(s.notes_end_ms) : null;
    const facts = [s.year ? String(s.year) : null, ...s.languages].filter(Boolean).join(" · ");
    const playing = this.preview.playingId === s.id;
    // #EDITION names game discs and song packs in real libraries: a quiet fact, never a tag.
    const meta = [
      s.keywords?.length ? `Tags: ${s.keywords.join(", ")}` : "",
      s.editions.length ? `Edition: ${s.editions.join(", ")}` : "",
      length ? `Singing until ${length}` : "",
      s.origins.length ? `Library: ${listOf(s.origins)}` : "",
    ].filter(Boolean);
    const children: (HTMLElement | null)[] = [
      art,
      h("h2", "detail-title", shownTitle(s)),
      h("p", "detail-artist", artistOf(s), facts ? h("span", "detail-facts", ` · ${facts}`) : null, tagChips(s, "detail-tags")),
      chips.length ? h("div", "chips", chips) : null,
      meta.length ? h("p", "detail-meta", meta.join(" · ")) : null,
      s.playable
        ? h(
            "div",
            "detail-action",
            h("span", "sing-key", h("kbd", {}, "Enter"), " Sing"),
            playing ? h("span", "preview-on", h("span", "eq", h("i"), h("i"), h("i"), h("i")), "Preview") : null,
            this.preview.muted ? h("span", "preview-off", "Preview off") : null,
          )
        : h(
            "div",
            "detail-blocked",
            h("strong", {}, s.needs_conversion ? "Needs conversion" : "Can't play this song"),
            h("p", {}, unplayableReason(s, detail)),
          ),
      this.highscoreBlock(s),
    ];
    this.el.replaceChildren(...children.filter((c): c is HTMLElement => c !== null));
  }

  /** Best three scores of the song, loaded with the detail. */
  private highscoreBlock(s: SongSummary): HTMLElement | null {
    const list = this.highscoreCache.get(s.id);
    if (!list || list === "loading" || list.length === 0) return null;
    return h(
      "div",
      "detail-scores",
      h("p", "detail-scores-title", "Highscores"),
      h(
        "ol",
        {},
        list.map((e) => h("li", {}, h("span", {}, e.player), h("small", {}, e.cents != null ? strictnessLabel(e) : e.difficulty), h("b", {}, String(e.score)))),
      ),
    );
  }

  private loadHighscores(s: SongSummary): void {
    if (this.highscoreCache.has(s.id)) return;
    this.highscoreCache.set(s.id, "loading");
    api
      .highscores(s, 3)
      .then((list) => {
        this.highscoreCache.set(s.id, list);
        if (focusedSong(this.state)?.id === s.id) this.render();
      })
      .catch(() => this.highscoreCache.delete(s.id));
  }

  /** Fetches the song's details (with its scores) unless they are cached. */
  load(s: SongSummary): void {
    this.loadHighscores(s);
    const cached = this.detailCache.get(s.id);
    if (cached) {
      // Most recently used last (the Map keeps insertion order).
      this.detailCache.delete(s.id);
      this.detailCache.set(s.id, cached);
      return;
    }
    while (this.detailCache.size >= DETAIL_CACHE_MAX) this.detailCache.delete(this.detailCache.keys().next().value!);
    const p = api
      .song(s.id)
      .then((d) => {
        this.detailCache.set(s.id, d);
        if (focusedSong(this.state)?.id === s.id) this.render();
        return d;
      })
      .catch(() => {
        this.detailCache.delete(s.id);
        return null;
      });
    this.detailCache.set(s.id, p);
  }
}
