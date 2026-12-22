/**
 * The lane gecko's "on a run" pose (`streak`: head thrown back, belting it out).
 *
 *  - `NoteRun` counts scored notes hit in a row from the scorer's decided segments: a note
 *    counts once the scorer has decided all of it, as hit when at least NOTE_HIT_SHARE of
 *    its time was sung on pitch, else the run starts over. Freestyle notes neither build
 *    nor break a run.
 *  - `LanePose` picks the gecko's pose per frame: asleep / listening / singing as before,
 *    and `streak` instead of singing while the voice is on and either the last RUN_NOTES
 *    scored notes were all hit or a golden note is being hit right now. Once shown, the
 *    streak pose stays at least POSE_HOLD_MS (no flicker when a run ends or the voice
 *    drops for a moment).
 */
import { isFree, type Note, type Track } from "./chart";
import type { SungSegment } from "./players";

/** Notes hit in a row for the streak pose. */
export const RUN_NOTES = 4;
/** A note is hit when this share of its time was sung on pitch (decided beats). */
export const NOTE_HIT_SHARE = 0.8;
/** The streak pose is shown at least this long before the gecko goes back. */
export const POSE_HOLD_MS = 400;

export class NoteRun {
  /** Scored notes hit in a row, up to the newest fully decided one. */
  run = 0;
  private notes: Note[];
  private next = 0;
  private seg = 0;

  constructor(track: Track) {
    this.notes = track.lines.flatMap((l) => l.notes).filter((n) => !isFree(n) && n.endMs > n.startMs);
  }

  /** `decided`: the scorer's decided segments (in time order); `decidedUntil`: song ms decided so far. */
  update(decided: readonly SungSegment[], decidedUntil: number): number {
    while (this.next < this.notes.length && this.notes[this.next].endMs <= decidedUntil) {
      const n = this.notes[this.next++];
      while (this.seg < decided.length && decided[this.seg].endMs <= n.startMs) this.seg++;
      let hit = 0;
      for (let k = this.seg; k < decided.length && decided[k].startMs < n.endMs; k++) {
        const s = decided[k];
        if (s.hit) hit += Math.max(0, Math.min(s.endMs, n.endMs) - Math.max(s.startMs, n.startMs));
      }
      this.run = hit >= (n.endMs - n.startMs) * NOTE_HIT_SHARE ? this.run + 1 : 0;
    }
    return this.run;
  }
}

export type GeckoPose = "asleep" | "listening" | "singing" | "streak";

export class LanePose {
  pose: GeckoPose = "listening";
  private since = -Infinity;

  /**
   * The pose for this frame. `voice`: the mic hears the singer now (with the short sing
   * hold); `run`: NoteRun.run; `goldenHit`: a golden note is being sung on pitch now.
   */
  update(now: number, asleep: boolean, voice: boolean, run: number, goldenHit: boolean): GeckoPose {
    const want: GeckoPose = asleep ? "asleep" : !voice ? "listening" : run >= RUN_NOTES || goldenHit ? "streak" : "singing";
    if (want === this.pose) return want;
    if (this.pose === "streak" && want !== "asleep" && now - this.since < POSE_HOLD_MS) return this.pose;
    this.pose = want;
    this.since = now;
    return want;
  }

  reset(): void {
    this.pose = "listening";
    this.since = -Infinity;
  }
}
