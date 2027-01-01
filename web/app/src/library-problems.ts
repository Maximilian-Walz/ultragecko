/** What is wrong with a song file, in plain words (the library overview, screens/library.ts). */
import type { ProblemEntry } from "@ultragecko/pitch/api-types.ts";

export const plural = (n: number, one: string): string => `${n.toLocaleString("en")} ${one}${n === 1 ? "" : "s"}`;

const MEDIA: Record<string, string> = {
  audio: "audio file",
  video: "video",
  cover: "cover",
  background: "background picture",
  vocals: "vocals track",
  instrumental: "instrumental track",
};

/** Different faults shown for one song at most. */
const MAX_FAULTS = 6;

export function reasons(s: Pick<ProblemEntry, "playable" | "needs_conversion" | "duplicate" | "missing_media" | "diagnostics" | "cut_short_ms">): string[] {
  const out: string[] = [];
  if (s.duplicate) out.push("An identical copy of a song that is listed already. This file can go.");
  if (s.needs_conversion) out.push("Its audio is in an old format (MP2) that the game cannot play, often in a file that is called .mp3. Convert it to a real MP3 with the same name.");
  for (const m of s.missing_media) {
    const what = MEDIA[m.kind] ?? m.kind;
    out.push(m.reason === "outside_folder" ? `The ${what} “${m.declared}” is outside the song's folder; the game only looks inside.` : `The ${what} “${m.declared}” is not in the song's folder.`);
  }
  if (s.cut_short_ms !== null) {
    out.push(`The music ends ${plural(Math.round(s.cut_short_ms / 1000), "second")} before the last note. Either the audio file is cut short and needs replacing, or the notes do not fit it.`);
  }
  // One line per kind of fault, the serious ones first: a file often has the same one many times.
  const kinds = new Map<string, { text: string; severity: string; times: number }>();
  for (const d of s.diagnostics) {
    // Old notations the game understands (the list leaves them out as well).
    if (d.kind === "deprecated" && d.severity !== "error") continue;
    const known = kinds.get(d.kind);
    if (known) known.times++;
    else kinds.set(d.kind, { text: d.line ? `Line ${d.line}: ${d.message}` : d.message, severity: d.severity, times: 1 });
  }
  const faults = [...kinds.values()].sort((a, b) => Number(b.severity === "error") - Number(a.severity === "error"));
  for (const f of faults.slice(0, MAX_FAULTS)) out.push(f.times > 1 ? `${f.text} (and ${f.times - 1} more like this)` : f.text);
  if (faults.length > MAX_FAULTS) out.push(`And ${plural(faults.length - MAX_FAULTS, "other kind")} of fault.`);
  if (!out.length) out.push(s.playable ? "Nothing is wrong with this file." : "The song file names no audio file that the game can play.");
  return out;
}
