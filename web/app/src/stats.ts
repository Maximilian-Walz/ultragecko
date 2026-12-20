/** Small numeric helpers for the sing-screen HUD and the sync check (`?synccheck`). */

export interface Summary {
  n: number;
  mean: number;
  min: number;
  max: number;
  p50: number;
  p95: number;
  p99: number;
  /** Mean of absolute values (useful for signed drift). */
  meanAbs: number;
  maxAbs: number;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function summarize(values: readonly number[]): Summary {
  const n = values.length;
  if (n === 0) return { n, mean: NaN, min: NaN, max: NaN, p50: NaN, p95: NaN, p99: NaN, meanAbs: NaN, maxAbs: NaN };
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  let sumAbs = 0;
  let maxAbs = 0;
  for (const v of values) {
    sum += v;
    sumAbs += Math.abs(v);
    maxAbs = Math.max(maxAbs, Math.abs(v));
  }
  return {
    n,
    mean: sum / n,
    min: sorted[0],
    max: sorted[n - 1],
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    meanAbs: sumAbs / n,
    maxAbs,
  };
}

/** Fixed-size ring buffer of recent samples (for the live HUD). */
export class RingBuffer {
  private readonly buf: Float64Array;
  private next = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    this.buf = new Float64Array(capacity);
  }

  push(v: number): void {
    this.buf[this.next] = v;
    this.next = (this.next + 1) % this.capacity;
    this.count = Math.min(this.count + 1, this.capacity);
  }

  values(): number[] {
    return Array.from(this.buf.subarray(0, this.count));
  }

  clear(): void {
    this.next = 0;
    this.count = 0;
  }
}

export const round = (v: number, digits = 2): number => (Number.isFinite(v) ? Number(v.toFixed(digits)) : v);

export function roundSummary(s: Summary, digits = 2): Summary {
  const out = { ...s };
  for (const k of Object.keys(out) as (keyof Summary)[]) out[k] = round(out[k], digits);
  return out;
}
