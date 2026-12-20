const NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

export function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

/** "A4" style name of the nearest note plus the deviation in cents. */
export function noteName(midi: number): { name: string; cents: number } {
  const n = Math.round(midi);
  return {
    name: `${NAMES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`,
    cents: Math.round((midi - n) * 100),
  };
}
