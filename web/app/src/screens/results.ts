/**
 * Results: one card per player (gecko, total, end title as a neon sign, breakdown, a
 * per-line accuracy strip), then the song's highscores. Scores of a completed,
 * non-practice run are saved to the server (`/api/v1/highscores`) first, so the list
 * already contains them: the entries just sung are highlighted in place, or named with
 * their rank in a "Not in the top 5" line.
 *
 * Reveal (setting "Effects"): a race. Every card has a vertical neon tube in the player's
 * colour on one 0–10,000 scale with faint marks at the title thresholds; all tubes fill at
 * the same rate while the scores count up with them, so higher scores keep climbing after
 * lower ones stop (sfx `startCountUp`: a rising step per 1,000 points of the leader, a
 * soft knock when another tube stops). The leader's tube flares when it stops; only then
 * the crown lands and each end title lights up with a closing chord by rank (`resolve`); the
 * sign's condition expresses the rank (Hibernating: switched off with a small "zzz";
 * lowest rank: half-lit and flickering; brighter and steadier upward; Ultragecko: blazing
 * with sparks) and the winner is crowned in the triumph pose. With two or more scored
 * players, last place (all tied for it, unless everyone is tied) stands there sheepishly in
 * the disappointed pose (a sleeping mic stays asleep). Effects off: the final state at once
 * (the chord still plays).
 *
 * `ResultsOptions.preview` (Settings → Preview results, `results-preview.ts`): the same
 * screen with made-up results; nothing is saved, the board and ranks are given.
 */
import { api, type Highscore, type NewHighscore } from "../api";
import type { InputEvent } from "../input";
import { settings, strictnessLabel } from "../settings";
import { shapeOf, shapeSvg } from "../theme/geckos";
import { END_TITLES, endRank, endTitle, HIBERNATING, isHibernating, lastPlace, resultPose, subline } from "../theme/ranks";
import { sfx } from "../theme/sfx";
import { lineInks, qualityStep, STEP_FILL } from "../sing/overview";
import { ResultsMusic } from "./results-music";
import { h } from "../ui/dom";
import { key } from "../ui/keys";
import { tagChips } from "../ui/tags";
import { geckoPicture } from "@ultragecko/pitch/gecko/picture.ts";
import type { GeckoAvatar, GeckoPose } from "@ultragecko/pitch/gecko/svg.ts";
import { artistOf, shownTitle } from "@ultragecko/pitch/queue.ts";
import type { PlayerResult, SingResult } from "./sing";
import type { Screen } from "./screen";

/** Race: ms for 10,000 points (all tubes fill at this one rate) with full / subtle effects. */
const RACE_MS = { full: 2600, subtle: 1400 } as const;
/** The leader's flare before the crown and the signs (ms). */
const FLARE_MS = { full: 450, subtle: 250 } as const;
/** Top of the tubes' scale. */
const SCALE = 10_000;
/**
 * Where the gecko's head is in a pose's picture (fraction of width), for what sits above it
 * (the crown). Only the crowned pose and the one that stands at the bottom of the podium are
 * measured (the others default to the middle).
 */
const HEAD_X: Partial<Record<GeckoPose, number>> = { triumph: 0.45, disappointed: 0.58 };
/** Highscores listed on the board. */
export const BOARD_SIZE = 5;


/** Sets a number (CSS `.tnum`: tabular figures, so a counting score does not jiggle). */
function setDigits(el: HTMLElement, value: number | string): void {
  const text = String(value);
  if (el.textContent !== text) el.textContent = text;
}

function digits(cls: string, value: number | string, tag: "b" | "p" = "b"): HTMLElement {
  const el = h(tag, `${cls} tnum`.trim());
  setDigits(el, value);
  return el;
}

/** "Today", "Yesterday", "12 Dec", "12 Dec 2025". */
function playedOn(unixS: number, now = new Date()): string {
  const d = new Date(unixS * 1000);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

interface CardState {
  p: PlayerResult;
  el: HTMLElement;
  score: HTMLElement;
  sign: HTMLElement;
  /** The race tube's fill (null: no tube, no mic). */
  tube: HTMLElement | null;
  /** The tube's title-threshold notches and their points. */
  marks: { el: HTMLElement; at: number }[];
  total: number;
  rank: number;
  hibernating: boolean;
  winner: boolean;
}

/** A highscore entry of this run: which player set it and where it ranks. */
interface Mine {
  id: number;
  rank: number;
  player: PlayerResult;
  entry: NewHighscore;
}

export interface ResultsOptions {
  /** Preview: made-up results; nothing is saved. */
  preview?: {
    /** The song's board as it would be after saving (top BOARD_SIZE). */
    board: Highscore[];
    /** Per scored player (in player order): the id and rank their entry got. */
    ranks: { id: number; rank: number }[];
    /** Controls shown beside the board (instead of "Enter Continue"). */
    bar?: HTMLElement;
  };
}

export class ResultsScreen implements Screen {
  readonly el: HTMLElement;
  private cards: HTMLElement[] = [];
  private states: CardState[] = [];
  private board = h("div", "results-board");
  /** Resolves once highscores were saved and the board loaded (tests wait for it). */
  readonly saved: Promise<void>;
  private raf = 0;
  private timers: number[] = [];
  private stopHum: (() => void) | null = null;
  private revealed = false;
  /** The song again, quietly, once the race and its chord are over (null: muted / no audio). */
  music: ResultsMusic | null;
  /** "Ctrl M Music off/on" in the hint line (the song select preview's mute, Ctrl+M). */
  private musicHint: HTMLElement = h("button", {
    class: "results-music-key",
    "data-sfx": "move", // as Ctrl+M
    tabindex: -1,
    onclick: (e: Event) => (e.stopPropagation(), this.toggleMusic()),
  });

  constructor(
    private readonly result: SingResult,
    private readonly onDone: () => void,
    private readonly opts: ResultsOptions = {},
  ) {
    const { song, players } = result;
    // Drawn 8.5rem wide: a thumbnail, not the full-size file.
    const cover = song.media.cover?.available ? api.coverUrl(song, 160) : null;
    const scored = players.filter((p) => p.summary);
    // The crown: the highest total of 2+ scored players; never for a sleeping mic.
    const awake = scored.filter((p) => !isHibernating(p.summary!.score.total, p.voicedShare));
    const best = Math.max(0, ...awake.map((p) => p.summary!.score.total));
    // Last place (2+ scored players, not everyone tied): the disappointed pose.
    const last = lastPlace(players.map((p) => p.summary?.score.total ?? null));
    this.states = players.map((p, i) => this.card(p, scored.length > 1 && best > 0 && awake.includes(p) && p.summary?.score.total === best, last[i]));
    this.cards = this.states.map((s) => s.el);
    const notes: string[] = [];
    if (result.practice) notes.push("Practice run (seeking was used) · highscores not saved");
    else if (result.finishedEarly) notes.push("Finished early · the rest of the song counts as not sung");
    const preview = opts.preview;
    this.board.append(h("div", "board-head", h("p", "board-title", "Highscores"), h("span", "board-sub", "…")));
    this.el = h(
      "div",
      `screen results${preview ? " preview" : ""}`,
      h(
        "div",
        "results-head",
        cover ? h("img", { src: cover, alt: "", class: "results-cover" }) : null,
        h(
          "div",
          {},
          h("p", "results-kicker", result.practice ? "Practice" : "Song complete"),
          h("h1", {}, shownTitle(song)),
          h("p", "results-artist", artistOf(song), tagChips(song, "results-tags")),
          notes.length ? h("p", "results-note", notes.join(" · ")) : null,
        ),
      ),
      // One or two players: the board goes beside the cards (16:9 has the room); more: below.
      h(
        "div",
        `results-main n${players.length}`,
        h(
          "div",
          {
            class: `results-players n${players.length}${players.length > 4 ? " many" : ""}${this.states.some((s) => s.winner) ? " crowned" : ""}`,
            style: `--cols:${Math.ceil(players.length / 2)}`,
          },
          this.cards,
        ),
        h(
          "div",
          "results-bottom",
          this.board,
          h(
            "div",
            "results-side",
            preview ? (preview.bar ?? null) : h("p", "key-hint results-keys", this.continueButton(), this.musicHint),
          ),
        ),
      ),
    );
    this.saved = this.saveAndLoad();
    this.music = ResultsMusic.available(song, settings.value.previewMuted) ? new ResultsMusic(song) : null;
    this.renderMusicHint();
  }

  /** Straight on, also while the next song's countdown runs (there, any key only stops it). */
  private continueButton(): HTMLElement {
    return h("button", { class: "go-btn", type: "button", tabindex: -1, onmousedown: (e: Event) => e.preventDefault(), onclick: () => this.onDone() }, h("kbd", {}, "Enter"), " Continue");
  }

  /** Whether the song can play here at all (it has audio). */
  private get hasMusic(): boolean {
    return ResultsMusic.available(this.result.song, false);
  }

  private renderMusicHint(): void {
    this.musicHint.replaceChildren(
      ...(this.hasMusic ? key("Ctrl M", settings.value.previewMuted ? "Music on" : "Music off", "mute") : []),
    );
  }

  /** Ctrl+M: the song select preview's mute (same persisted setting) also mutes the replay here. */
  toggleMusic(): void {
    const muted = !settings.value.previewMuted;
    settings.update({ previewMuted: muted });
    if (muted) {
      this.music?.stop();
      this.music = null;
    } else if (!this.music && this.hasMusic) {
      this.music = new ResultsMusic(this.result.song);
      if (this.revealed) this.music.start();
    }
    this.renderMusicHint();
  }

  /** The hint for the preview's own key line. */
  musicKey(): HTMLElement {
    return this.musicHint;
  }

  private card(p: PlayerResult, winner: boolean, last = false): CardState {
    const s = p.summary;
    const name = h("p", "result-name", h("span", "player-shape"), h("span", {}, p.name));
    name.firstElementChild!.innerHTML = shapeSvg(shapeOf(p.slot));
    const head = h(
      "div",
      "result-top",
      name,
      h("span", "result-tag", [strictnessLabel(p), p.voiceName].filter(Boolean).join(" · ")),
    );
    if (!s) {
      const el = h(
        "div",
        { class: "result-card nomic", style: `--player:${p.color}` },
        this.stage(p.gecko, "asleep", false, false),
        head,
        h("p", "result-score dim", "—"),
        h("p", "result-note", "No microphone assigned"),
      );
      return { p, el, score: el.querySelector(".result-score")!, sign: h("p"), tube: null, marks: [], total: 0, rank: 0, hibernating: false, winner: false };
    }
    const total = s.score.total;
    const hibernating = isHibernating(total, p.voicedShare);
    const rank = hibernating ? 0 : endRank(total);
    const pose = resultPose(rank, hibernating, winner, last);
    const title = hibernating ? HIBERNATING : endTitle(total);
    const sign = h("p", { class: `result-title sign sign-r${rank}`, "data-rank": rank });
    // One span per letter: a broken sign flickers letter by letter.
    [...title].forEach((ch, i) => sign.append(h("span", { class: "ch", style: `--i:${i}` }, ch === " " ? " " : ch)));
    const sub = subline(rank, `${this.result.song.id}|${p.name}|${total}|${p.slot}`);
    const strip = h("div", "result-strip");
    const byLine = new Map(p.lines.map((r) => [r.line, r]));
    // As on the sing screen's song overview: the player's own colour, brighter and fuller
    // the better the line (one wash, filled from the bottom); lines not sung stay neutral.
    const ink = lineInks(p.color);
    for (let i = 0; i < p.lineCount; i++) {
      const r = byLine.get(i);
      const cell = h("span", r ? "cell" : "cell empty");
      if (r) {
        const step = qualityStep(r.perfection);
        const fill = `${STEP_FILL[step] * 100}%`;
        cell.style.background = `linear-gradient(to top, ${ink.steps[step]} ${fill}, ${ink.base} ${fill})`;
        cell.title = `Line ${i + 1}: ${Math.round(r.perfection * 100)} %`;
      }
      strip.append(cell);
    }
    const pct = s.total_beats ? Math.round((100 * s.hit_beats) / s.total_beats) : 0;
    const row = (label: string, value: number, cls = "") => h("div", `result-row ${cls}`, h("span", {}, label), digits("", value));
    const score = digits("result-score", 0, "p");
    const fill = h("span", "tube-fill");
    const marks = END_TITLES.slice(1).map((t) => ({ el: h("span", { class: "tube-mark", style: `bottom:${(t.from / SCALE) * 100}%` }), at: t.from }));
    const tube = h("div", { class: "result-tube", "aria-hidden": "true" }, marks.map((m) => m.el), fill);
    const el = h(
      "div",
      { class: `result-card${winner ? " winner" : ""}${hibernating ? " hibernating" : ""}`, style: `--player:${p.color}` },
      tube,
      this.stage(p.gecko, pose, winner, hibernating, rank),
      head,
      score,
      sign,
      h("p", "result-subline", sub),
      h(
        "div",
        "result-rows",
        row("Notes", s.score.notes),
        row("Golden notes", s.score.golden, "gold"),
        row("Line bonus", s.score.line_bonus),
      ),
      h("div", "result-strip-label", h("span", {}, "Lines"), h("span", {}, `${s.perfect_lines} perfect · ${pct} % of beats hit`)),
      strip,
      h("p", "result-rank"),
    );
    return { p, el, score, sign, tube: fill, marks, total, rank, hibernating, winner };
  }

  /** The gecko with its neon extras (crown, zzz, sparks), drawn in code over the art. */
  private stage(gecko: GeckoAvatar, pose: GeckoPose, winner: boolean, hibernating: boolean, rank = 0): HTMLElement {
    // The figure is exactly the drawn gecko, so the crown can sit on its head.
    const figure = h("span", "result-figure", geckoPicture(pose, gecko, "result-gecko"));
    const stage = h("div", `result-stage pose-${pose}`, figure);
    const headX = HEAD_X[pose];
    if (headX !== undefined) figure.style.setProperty("--head-x", String(headX));
    if (winner) {
      const crown = h("div", "crown");
      crown.innerHTML =
        '<svg viewBox="0 0 64 40" aria-hidden="true"><path class="crown-glow" d="M6 34 L4 10 L19 22 L32 4 L45 22 L60 10 L58 34 Z"/><path class="crown-line" d="M6 34 L4 10 L19 22 L32 4 L45 22 L60 10 L58 34 Z"/><circle class="crown-gem" cx="32" cy="25" r="3.2"/></svg>';
      figure.append(crown);
    }
    if (hibernating) stage.append(h("div", "zzz", h("span", {}, "z"), h("span", {}, "z"), h("span", {}, "z")));
    if (rank >= 8) {
      const sparks = h("div", "sparks");
      for (let i = 0; i < 12; i++) sparks.append(h("span", { style: `--a:${(i * 30 + (i % 3) * 7) % 360}deg;--d:${(i * 0.37) % 1.6}s` }));
      stage.append(sparks);
    }
    return stage;
  }

  /** Rank the sound follows: the best end title on screen (0: everyone hibernates; null: nobody scored). */
  private soundRank(): number | null {
    const scored = this.states.filter((s) => s.p.summary);
    return scored.length ? Math.max(...scored.map((s) => s.rank)) : null;
  }

  /** Sets a card's tube and score to `points` (capped at its total); `racing`: notches flash as they are passed. */
  private show(s: CardState, points: number, racing = false): void {
    const v = Math.min(s.total, Math.round(points));
    setDigits(s.score, v);
    s.tube?.style.setProperty("--fill", String(Math.min(1, v / SCALE)));
    for (const m of s.marks) {
      if (v < m.at || m.el.classList.contains("passed")) continue;
      m.el.classList.add("passed");
      if (racing) m.el.classList.add("hit");
    }
  }

  /** The race's length (ms): the top score at the common rate. */
  private raceMs(): number {
    const fx = settings.value.effects === "full" ? "full" : "subtle";
    const top = Math.max(0, ...this.states.filter((s) => s.p.summary).map((s) => s.total));
    return (Math.min(top, SCALE) / SCALE) * RACE_MS[fx];
  }

  mount(): void {
    const fx = settings.value.effects;
    if (fx === "off") {
      this.reveal();
      return;
    }
    const msPerPoint = RACE_MS[fx] / SCALE;
    const dur = this.raceMs();
    const racers = this.states.filter((s) => s.p.summary);
    const top = Math.max(0, ...racers.map((s) => s.total));
    this.el.classList.add("counting");
    const rank = this.soundRank();
    if (rank) {
      const steps = Array.from({ length: Math.floor(Math.min(top, SCALE) / 1000) }, (_, i) => ((i + 1) * 1000 * msPerPoint) / 1000);
      const stops = racers.filter((s) => s.total < top && s.total > 0).map((s) => (s.total * msPerPoint) / 1000);
      this.stopHum = sfx.startCountUp(dur / 1000, rank, { steps, stops });
    }
    const t0 = performance.now();
    const step = (now: number) => {
      const points = (now - t0) / msPerPoint;
      for (const s of racers) this.show(s, points, true);
      if (points < top) {
        this.raf = requestAnimationFrame(step);
        return;
      }
      // The leader's tube flares; then the crown and the signs.
      for (const s of racers) if (s.total === top && top > 0) s.el.classList.add("flare");
      this.timers.push(window.setTimeout(() => this.reveal(), FLARE_MS[fx]));
    };
    this.raf = requestAnimationFrame(step);
  }

  /** Final state: scores, lit signs, the crown, the closing chord. */
  private reveal(): void {
    if (this.revealed) return;
    this.revealed = true;
    cancelAnimationFrame(this.raf);
    this.stopHum?.();
    this.stopHum = null;
    const rank = this.soundRank();
    if (rank !== null) sfx.resolve(rank);
    for (const s of this.states) if (s.p.summary) this.show(s, s.total);
    this.el.classList.remove("counting");
    this.el.classList.add("revealed");
    // After the closing chord, never over it.
    if (this.music) this.timers.push(window.setTimeout(() => this.music?.start(), 1400));
  }

  unmount(): void {
    cancelAnimationFrame(this.raf);
    this.stopHum?.();
    this.music?.stop();
    for (const t of this.timers) clearTimeout(t);
  }

  private async saveAndLoad(): Promise<void> {
    const { song, players, completed, practice } = this.result;
    const scored = players.map((p, i) => ({ p, i })).filter(({ p }) => p.summary);
    const entries: NewHighscore[] = scored.map(({ p }) => ({
      player: p.name,
      score: p.summary!.score.total,
      notes: p.summary!.score.notes,
      golden: p.summary!.score.golden,
      line_bonus: p.summary!.score.line_bonus,
      difficulty: p.difficulty,
      cents: p.cents,
      voice: p.voice,
    }));
    const preview = this.opts.preview;
    const mine: Mine[] = [];
    if ((completed && !practice && scored.length) || preview) {
      try {
        // The preview never writes: its ranks are made up.
        const ranks = preview ? preview.ranks : await api.saveHighscores(song, entries);
        let best = false;
        ranks.forEach((r, j) => {
          if (!scored[j]) return;
          mine.push({ id: r.id, rank: r.rank, player: scored[j].p, entry: entries[j] });
          const el = this.cards[scored[j].i].querySelector(".result-rank");
          if (!el) return;
          el.textContent = r.rank === 1 ? "New highscore!" : `#${r.rank} for this song`;
          el.classList.toggle("best", r.rank === 1);
          if (r.rank === 1 && (scored[j].p.summary?.score.total ?? 0) > 0) best = true;
        });
        // A spark for a new highscore, once the count-up and its chord have landed.
        if (best) {
          const fx = settings.value.effects === "full" ? "full" : "subtle";
          const wait = this.revealed ? 0 : this.raceMs() + FLARE_MS[fx] + 450;
          this.timers.push(window.setTimeout(() => sfx.play("spark"), wait));
        }
      } catch (e) {
        console.error(e);
      }
    }
    try {
      this.renderBoard(preview ? preview.board : await api.highscores(song, BOARD_SIZE), mine);
    } catch (e) {
      console.error(e);
      this.renderBoard([], mine);
    }
  }

  /**
   * The song's top BOARD_SIZE: rank, player, difficulty, score, date in columns. Entries
   * of this run are lit in their player's colour where they landed; ones below the top
   * follow in one "Not in the top 5" line with their rank.
   */
  private renderBoard(list: Highscore[], mine: Mine[]): void {
    const byId = new Map(mine.map((m) => [m.id, m]));
    const row = (pos: number, player: string, diff: string, meta: string, score: number, at: number, m?: Mine) => {
      const li = h(
        "li",
        { class: `board-row${m ? " mine" : ""}`, style: m ? `--player:${m.player.color}` : null },
        h("span", "board-pos", String(pos)),
        h("span", "board-player", m ? h("span", "player-shape") : null, h("span", "board-name", player), m ? h("span", "board-new", "New") : null),
        h("span", "board-meta", diff + meta),
        digits("board-score", score),
        h("span", "board-date", playedOn(at)),
      );
      if (m) li.querySelector(".player-shape")!.innerHTML = shapeSvg(shapeOf(m.player.slot));
      return li;
    };
    const rows = list.map((e, i) => row(i + 1, e.player, strictnessLabel(e), e.same_chart ? "" : " · older chart", e.score, e.played_at, byId.get(e.id)));
    const shown = new Set(list.map((e) => e.id));
    const below = mine.filter((m) => !shown.has(m.id)).sort((a, b) => a.rank - b.rank);
    const head = h(
      "div",
      "board-head",
      h("p", "board-title", "Highscores"),
      h("span", "board-sub", list.length ? `Top ${BOARD_SIZE} for this song` : ""),
    );
    if (!list.length) {
      const why = this.result.practice
        ? "Practice runs are not saved."
        : this.result.players.some((p) => p.summary)
          ? ""
          : "Sing with a microphone to set the first one.";
      this.board.replaceChildren(head, h("p", "board-empty", "No highscores for this song yet.", why ? h("span", {}, ` ${why}`) : null));
      return;
    }
    const cols = h(
      "div",
      "board-row board-cols",
      h("span", "board-pos", "#"),
      h("span", "board-player", "Player"),
      h("span", "board-meta", "Difficulty"),
      h("span", "board-score", "Score"),
      h("span", "board-date", "Date"),
    );
    this.board.replaceChildren(head, cols, h("ol", "board-list", rows));
    // Entries below the top: one line, each with its rank, in the player's colour.
    if (below.length)
      this.board.append(
        h(
          "p",
          "board-below",
          h("span", "board-below-label", `Not in the top ${BOARD_SIZE}`),
          below.map((m) => {
            const chip = h(
              "span",
              { class: "board-chip", style: `--player:${m.player.color}` },
              h("span", "player-shape"),
              h("span", "board-name", m.entry.player),
              h("b", {}, `#${m.rank}`),
            );
            chip.firstElementChild!.innerHTML = shapeSvg(shapeOf(m.player.slot));
            return chip;
          }),
        ),
      );
  }

  handleInput(e: InputEvent): boolean {
    if (e.action === "confirm" || e.action === "back") {
      this.onDone();
      return true;
    }
    if (e.action === "mute") {
      this.toggleMusic();
      return true;
    }
    return false;
  }
}
