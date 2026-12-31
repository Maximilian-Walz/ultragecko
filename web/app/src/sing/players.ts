/**
 * Per-player state on the sing screen: the seam between inputs/scoring and drawing.
 *
 *  - `pitchSource` delivers detected pitch frames already mapped to *song time* (the
 *    audio clock, not display time); see sing/scoring.ts and docs/mic-timing.md.
 *  - the player's scorer consumes them each frame and fills `sung`/`provisional`
 *    (drawn as bars over the target notes), `score` and `popups`.
 *  - `mic` is the live input state for the lane's indicator.
 * The highway and lane labels only read this structure; they never talk to inputs.
 */
import { avatarFromName, geckoColor } from "@ultragecko/pitch/gecko/avatar.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import type { Difficulty } from "../settings";
import type { LivePitch } from "./pitch-dot";

/** A stretch of sung pitch, already judged against the target note. */
export interface SungSegment {
  startMs: number;
  endMs: number;
  /** Sung pitch, fractional MIDI note, folded by the scorer to the octave nearest the target. */
  midi: number;
  /** The same pitch in the lane's coordinates (see chart.ts `Note.lanePitch`). */
  lanePitch: number;
  /** True when it matched the target note's pitch. */
  hit: boolean;
  golden: boolean;
}

/** One detected pitch sample in song time. */
export interface PitchSample {
  songMs: number;
  /** Fractional MIDI note, or null when unvoiced. */
  midi: number | null;
  level: number;
}

/** Source of a player's pitch samples. */
export interface PitchSource {
  /** Returns the samples that arrived since the last call. */
  drain(): PitchSample[];
}

/** A line rating popup ("Unreal") shown in the lane. */
export interface Popup {
  text: string;
  /** The scorer's line rating 0..8. */
  rating: number;
  /** performance.now() when it appeared. */
  born: number;
}

export type MicStatus = "ok" | "silent" | "lost" | "none";

export interface MicIndicator {
  status: MicStatus;
  /** Smoothed level 0..1 (meter scale, not RMS). */
  level: number;
  /** True while the mic hears a voiced pitch. */
  voice: boolean;
  label: string;
}

export interface PlayerState {
  /** 0-based player slot: the order of the lanes, and the player's shape. */
  slot: number;
  name: string;
  gecko: GeckoAvatar;
  /** CSS colour of the player's lane accents: the gecko's. */
  color: string;
  /** Index into the song's tracks (duets: which voice this player sings). */
  track: number;
  difficulty: Difficulty;
  micKey: string | null;
  pitchSource: PitchSource | null;
  /** The scorer's decided segments (scoring; the lanes draw `display`). */
  sung: SungSegment[];
  /** The scorer's segments not decided yet (redrawn every frame). */
  provisional: SungSegment[];
  /** What the lane draws: bars from the newest frames, coloured by the scorer (sung-display.ts). */
  display: SungSegment[];
  /** null when the player has no mic (not scored). */
  score: number | null;
  popups: Popup[];
  mic: MicIndicator;
  /** The mic's live pitch for the playhead's pitch dot (pitch-dot.ts); null without a mic. */
  livePitch: LivePitch | null;
  /** Completed lines by chart line index (`Line.chartIndex`): how well each was sung. */
  lineResults: Map<number, LineGrade>;
  /** Scored notes hit in a row so far (decided; sing/streak.ts): the gecko's streak pose. */
  run: number;
}

/** Outcome of one sung line, for the song overview. */
export interface LineGrade {
  /** Share of the line's beats hit, 0..1. */
  perfection: number;
  /** 0..8 (awful..perfect). */
  rating: number;
}

/** Who sings a song: a player and the place they took. */
export interface Singer {
  /** 0-based place. */
  slot: number;
  /** Mic key; null: nobody has a microphone (the song plays unscored). */
  key: string | null;
  name: string;
  /** Default: the one the name gets. */
  gecko?: GeckoAvatar;
  difficulty: Difficulty;
}

/** The lane of a song played without any microphone. */
export const UNSCORED_SINGER: Singer = { slot: 0, key: null, name: "Player 1", difficulty: "medium" };

/**
 * The lanes of the song's singers. `tracks` gives each one's voice (duets); by default they
 * alternate between the voices.
 */
export function createPlayers(singers: Singer[], trackCount: number, tracks?: number[]): PlayerState[] {
  return singers.map((s) => ({ ...s, gecko: s.gecko ?? avatarFromName(s.name) })).map((s, i) => ({
    slot: s.slot,
    name: s.name,
    gecko: s.gecko,
    color: geckoColor(s.gecko),
    track: tracks?.[i] ?? (trackCount > 0 ? i % trackCount : 0),
    difficulty: s.difficulty,
    micKey: s.key,
    pitchSource: null,
    sung: [],
    provisional: [],
    display: [],
    score: null,
    popups: [],
    lineResults: new Map(),
    run: 0,
    mic: { status: s.key ? "lost" : "none", level: 0, voice: false, label: "" },
    livePitch: null,
  }));
}
