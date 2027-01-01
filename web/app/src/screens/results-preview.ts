/**
 * Settings → Preview results: the real results screen with made-up results, to see and
 * hear every end title without singing for it. ←/→ step through the titles (Hibernating,
 * Terrarium decor … Ultragecko), ↑/↓ change the number of players (1–9), Enter replays
 * the reveal, Esc goes back. Player 1 shows the chosen title; the others show neighbouring
 * ones, so four players show four different signs. Nothing is saved: the highscore board
 * and ranks are made up too.
 */
import type { LineResult } from "@ultragecko/game-wasm";
import { avatarFromName, geckoColor } from "@ultragecko/pitch/gecko/avatar.ts";
import { api, type Highscore, type SongDetail } from "../api";
import type { InputEvent } from "../input";
import { mics } from "../mics/manager";
import { defaultSingers } from "../sing/singers";
import { END_TITLES, HIBERNATING } from "../theme/ranks";
import { h } from "../ui/dom";
import { BOARD_SIZE, ResultsScreen } from "./results";
import type { Screen } from "./screen";
import type { PlayerResult, SingResult } from "./sing";
import { MAX_SINGERS } from "../settings";

/** Index 0: Hibernating, 1..8: the end titles. */
export const PREVIEW_TITLES = [HIBERNATING, ...END_TITLES.map((t) => t.title)];
/** A total inside each title's range (Hibernating: below 300 with a silent mic). */
const TOTALS = [120, 1240, 3060, 4580, 5620, 6890, 8040, 8770, 9640];
/** Title offsets of players 2–9 from player 1's. */
const LINES = 36;
/** Made-up board entries that the preview's results are ranked among. */
const OTHERS: [string, number, Highscore["difficulty"], number][] = [
  ["Mira", 9380, "hard", 3],
  ["Jonas", 8610, "medium", 12],
  ["Lea", 7420, "medium", 40],
  ["Felix", 6150, "easy", 2],
  ["Sam", 4720, "medium", 95],
  ["Ivy", 3310, "easy", 400],
];

/** Small deterministic noise for the line strip. */
function noise(i: number, seed: number): number {
  const x = Math.sin(i * 12.9898 + seed * 78.233) * 43758.5453;
  return x - Math.floor(x) - 0.5;
}

function fakeSong(): SongDetail {
  return {
    id: "preview",
    title: "Preview song",
    artist: "ultragecko",
    media: {},
  } as unknown as SongDetail;
}

function fakePlayer(slot: number, titleIndex: number): PlayerResult {
  const s = defaultSingers(mics())[slot];
  const name = s?.name || `Player ${slot + 1}`;
  const gecko = s?.gecko ?? avatarFromName(name);
  const total = TOTALS[titleIndex];
  const frac = total / 10_000;
  const golden = Math.round(total * 0.09);
  const lineBonus = Math.round(total * 0.1);
  const lines: LineResult[] = [];
  for (let i = 0; i < LINES; i++) {
    const perfection = Math.max(0, Math.min(1, titleIndex === 0 ? 0 : frac + noise(i, slot + titleIndex) * 0.5));
    lines.push({ line: i, hit_units: 0, max_units: 0, perfection, rating: Math.round(perfection * 8) } as LineResult);
  }
  const totalBeats = 420;
  return {
    name,
    gecko,
    color: geckoColor(gecko),
    difficulty: s?.difficulty ?? "medium",
    cents: s?.cents ?? null,
    voice: null,
    voiceName: null,
    summary: {
      score: { notes: total - golden - lineBonus, golden, line_bonus: lineBonus, total },
      notes_exact: 0,
      golden_exact: 0,
      line_bonus_exact: 0,
      hit_beats: Math.round(totalBeats * frac),
      decided_beats: totalBeats,
      total_beats: totalBeats,
      golden_hit_beats: 0,
      golden_total_beats: 0,
      lines_completed: LINES,
      lines_total: LINES,
      perfect_lines: lines.filter((l) => l.perfection >= 0.9).length,
      frames: { accepted: 0, too_late: 0, invalid: 0, duplicates: 0 },
    },
    lines,
    lineCount: LINES,
    slot,
    voicedShare: titleIndex === 0 ? 0 : 0.8,
  };
}

export class ResultsPreviewScreen implements Screen {
  readonly el = h("div", "screen results-preview");
  /** Plays its own sounds (the reveal); main.ts adds no interface sound for its keys. */
  readonly quietInput = true;
  /** 0: Hibernating, 1..8: end titles. */
  titleIndex = 1;
  players = 1;
  results: ResultsScreen | null = null;
  private song: SongDetail = fakeSong();
  private mounted = false;

  constructor(
    private readonly onBack: () => void,
    songId: string | null = null,
  ) {
    this.players = Math.max(1, Math.min(MAX_SINGERS, defaultSingers(mics()).length));
    // The song shown in the header: the one focused in song select, if any.
    if (songId)
      void api
        .song(songId)
        .then((d) => {
          this.song = d;
          if (this.mounted) this.show();
        })
        .catch(() => {});
  }

  /** Player i's title index. */
  /** Player i's title: the chosen one, then its nearest neighbours (all different). */
  private titleOf(i: number): number {
    const near: number[] = [];
    for (let d = 0; near.length <= i && d < PREVIEW_TITLES.length; d++)
      for (const t of d ? [this.titleIndex - d, this.titleIndex + d] : [this.titleIndex])
        if (t >= 0 && t < PREVIEW_TITLES.length) near.push(t);
    return near[i];
  }

  private build(): SingResult & { board: Highscore[]; ranks: { id: number; rank: number }[] } {
    const players = Array.from({ length: this.players }, (_, i) => fakePlayer(i, this.titleOf(i)));
    const now = Math.floor(Date.now() / 1000);
    const all: (Highscore & { mine?: number })[] = [
      ...OTHERS.map(([player, score, difficulty, days], i) => this.entry(i + 1, player, score, difficulty, now - days * 86_400)),
      ...players.map((p, i) => ({ ...this.entry(100 + i, p.name, p.summary!.score.total, p.difficulty, now), cents: p.cents, mine: i })),
    ].sort((a, b) => b.score - a.score);
    const ranks = players.map((_, i) => ({ id: 100 + i, rank: all.findIndex((e) => e.mine === i) + 1 }));
    return {
      song: this.song,
      players,
      completed: true,
      practice: false,
      finishedEarly: false,
      board: all.slice(0, BOARD_SIZE).map(({ mine: _, ...e }) => e),
      ranks,
    };
  }

  private entry(id: number, player: string, score: number, difficulty: Highscore["difficulty"], at: number): Highscore {
    return {
      id,
      song_id: this.song.id,
      artist: this.song.artist,
      title: this.song.title,
      player,
      score,
      notes: 0,
      golden: 0,
      line_bonus: 0,
      difficulty,
      cents: null,
      voice: null,
      played_at: at,
      same_chart: true,
    };
  }

  private bar(): HTMLElement {
    const btn = (label: string | HTMLElement, cls: string, on: () => void, title?: string) =>
      h("button", { class: cls, tabindex: -1, title: title ?? null, onclick: (e: Event) => (e.stopPropagation(), on()) }, label);
    const n = PREVIEW_TITLES.length;
    return h(
      "div",
      "preview-bar",
      h("p", "preview-kicker", "Preview", h("span", {}, "nothing is saved")),
      h(
        "div",
        "preview-step",
        btn("‹", "arrow", () => this.step(-1), "Previous title (←)"),
        h("span", "preview-title", PREVIEW_TITLES[this.titleIndex], h("small", {}, `${this.titleIndex + 1} / ${n}`)),
        btn("›", "arrow", () => this.step(1), "Next title (→)"),
      ),
      h(
        "div",
        "preview-players",
        h("span", "preview-label", "Players"),
        Array.from({ length: MAX_SINGERS }, (_, i) => i + 1).map((k) => btn(String(k), `preview-num${k === this.players ? " on" : ""}`, () => this.setPlayers(k), `${k} ${k === 1 ? "player" : "players"} (↑↓)`)),
      ),
      h(
        "p",
        "key-hint preview-keys",
        btn(h("span", {}, h("kbd", {}, "Enter"), " Replay"), "preview-key", () => this.show()),
        btn(h("span", {}, h("kbd", {}, "Esc"), " Back"), "preview-key", () => this.onBack()),
        h("span", {}, h("kbd", {}, "←→"), " Title  ", h("kbd", {}, "↑↓"), " Players"),
        h("span", "preview-music"),
      ),
    );
  }

  /** (Re)builds the results screen: the reveal and its sound play again. */
  show(): void {
    const r = this.build();
    this.results?.unmount();
    const results = new ResultsScreen(r, () => {}, { preview: { board: r.board, ranks: r.ranks, bar: this.bar() } });
    this.results = results;
    this.el.replaceChildren(results.el);
    results.el.querySelector(".preview-music")?.replaceChildren(results.musicKey());
    results.mount();
  }

  step(dir: number): void {
    const next = Math.max(0, Math.min(PREVIEW_TITLES.length - 1, this.titleIndex + dir));
    if (next === this.titleIndex) return;
    this.titleIndex = next;
    this.show();
  }

  setPlayers(n: number): void {
    const next = Math.max(1, Math.min(MAX_SINGERS, n));
    if (next === this.players) return;
    this.players = next;
    this.show();
  }

  mount(): void {
    this.mounted = true;
    this.show();
  }

  unmount(): void {
    this.mounted = false;
    this.results?.unmount();
  }

  handleInput(e: InputEvent): boolean {
    switch (e.action) {
      case "left":
      case "right":
        this.step(e.action === "left" ? -1 : 1);
        return true;
      case "up":
      case "down":
        this.setPlayers(this.players + (e.action === "up" ? 1 : -1));
        return true;
      case "confirm":
        this.show();
        return true;
      case "mute":
        this.results?.toggleMusic();
        return true;
      case "back":
      case "menu":
        this.onBack();
        return true;
      default:
        return false;
    }
  }
}
