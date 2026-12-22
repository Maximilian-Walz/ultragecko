/**
 * Evening out song volume ("Even out song volume" in Settings): every song plays at about
 * the same loudness, so the volume does not need adjusting between songs.
 *
 * The server measures each song's audio after a scan (integrated loudness per ITU-R
 * BS.1770 / EBU R128 in LUFS, and its true peak in dBTP; crates/server/src/library/
 * loudness.rs) and sends both with the song. The gain brings the song to `TARGET_LUFS`:
 *  - a boost never lifts the true peak above `PEAK_CEILING_DB` (no clipping; there is no
 *    limiter or compressor), so a quiet song with loud peaks gets less than it would need;
 *  - the gain stays within `MIN_GAIN_DB`…`MAX_GAIN_DB`;
 *  - songs without a measurement (not measured yet, a format the server cannot decode,
 *    silence) play unchanged.
 * It is chosen when a song (or a preview) starts and never changes while it plays.
 */

/**
 * The level songs are brought to. Chosen from the measured library (docs/game-ui.md): most
 * songs are mastered louder, so most are turned down, and quiet ones need only small boosts.
 */
export const TARGET_LUFS = -16;
/** A boost never lifts the song's true peak above this (dBTP). */
export const PEAK_CEILING_DB = -1;
export const MIN_GAIN_DB = -12;
export const MAX_GAIN_DB = 9;

/** What the gain is computed from (a SongSummary or SongDetail). */
export interface Loudness {
  loudness_lufs?: number | null;
  peak_db?: number | null;
}

/** The gain (dB) for a song; 0 when evening out is off or the song was not measured. */
export function songGainDb(song: Loudness, evenOut: boolean): number {
  const lufs = song.loudness_lufs;
  const peak = song.peak_db;
  if (!evenOut || typeof lufs !== "number" || typeof peak !== "number" || !Number.isFinite(lufs) || !Number.isFinite(peak)) return 0;
  let gain = TARGET_LUFS - lufs;
  // Boosts stop where the peaks would reach the ceiling; cuts are never limited by the peak.
  if (gain > 0) gain = Math.max(0, Math.min(gain, PEAK_CEILING_DB - peak));
  return Math.min(MAX_GAIN_DB, Math.max(MIN_GAIN_DB, gain));
}

/** `songGainDb` as a linear factor. */
export function songGain(song: Loudness, evenOut: boolean): number {
  return dbToGain(songGainDb(song, evenOut));
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}
