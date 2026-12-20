// Timestamps of the pitch worklet's input stream (pitch-worklet.ts), as a pure function so it
// can be tested without an AudioWorklet.

/**
 * The context time of sample 0 of the stream, given the anchor so far (`null` before the
 * first block), the samples fed before this block and the context time of this block.
 *
 * Sample n of the stream is at `streamStart + n / sampleRate`. Blocks normally arrive back to
 * back, so the anchor stays. But the input can be inactive for a while (a capture that has not
 * started delivering yet, a gap): the stream then continues later than counted, and without
 * re-anchoring every following frame would carry that gap as a constant delay. So whenever a
 * block's time differs from the counted one by more than one sample, the stream is
 * re-anchored to make this block's first sample land at `blockTime`.
 */
export function anchorStream(streamStart: number | null, fed: number, blockTime: number, sampleRate: number): number {
  const expected = streamStart === null ? null : streamStart + fed / sampleRate;
  if (expected === null || Math.abs(blockTime - expected) > 1 / sampleRate) return blockTime - fed / sampleRate;
  return streamStart!;
}
