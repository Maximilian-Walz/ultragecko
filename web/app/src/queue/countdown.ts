/** The opt-in's countdown (queue/join-panel.ts), without a clock or a screen: seconds tick from outside. */

/** After somebody joined, while others still can (only after the queue's auto-advance). */
export const JOIN_S = 15;
/** Once nobody else can join. */
export const FULL_S = 5;

export class JoinCountdown {
  /** Seconds left; null: not counting. */
  remaining: number | null = null;
  private stopped = false;
  private wasFull = false;
  private singers = new Set<string>();

  /** `auto`: the song came up by the queue's auto-advance; one picked by hand only counts down when full. */
  constructor(private readonly auto: boolean) {}

  /** Who joined changed, or who could. `singers`: without those who still have to say that they are there. */
  update(singers: readonly string[], full: boolean): void {
    const joined = singers.some((k) => !this.singers.has(k));
    const { wasFull } = this;
    this.singers = new Set(singers);
    this.wasFull = full;
    if (this.stopped) return;
    if (!singers.length) this.remaining = null;
    else if (full) this.remaining = Math.min(this.remaining ?? FULL_S, FULL_S);
    else if (!this.auto) this.remaining = null;
    else if (joined || wasFull || this.remaining === null) this.remaining = JOIN_S;
  }

  /** Stops a running countdown for good; returns whether one was running. */
  cancel(): boolean {
    if (this.remaining === null) return false;
    this.remaining = null;
    this.stopped = true;
    return true;
  }

  /** One second passed; true: time is up. */
  tick(): boolean {
    if (this.remaining === null) return false;
    this.remaining -= 1;
    return this.remaining <= 0;
  }
}
