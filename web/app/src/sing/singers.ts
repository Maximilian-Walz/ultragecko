/** Who sings the next song, as far as it is known without asking (settings `singerMode`). */
import type { MicManager } from "../mics/manager";
import type { Player } from "../mics/types";
import { MAX_SINGERS } from "../settings";
import { UNSCORED_SINGER, type Singer } from "./players";

function toSingers(players: Player[]): Singer[] {
  return players.slice(0, MAX_SINGERS).map((p, slot) => ({ slot, key: p.key, name: p.name, difficulty: p.difficulty }));
}

/** The fixed singers, or the unscored lane when nobody could join (no connected player); null: ask. */
export function knownSingers(m: Pick<MicManager, "fixedSingers" | "players">): Singer[] | null {
  const fixed = m.fixedSingers();
  if (fixed.length) return toSingers(fixed);
  return m.players().some((p) => p.connected) ? null : [UNSCORED_SINGER];
}

/** Singers without asking: the known ones, else the first players of the list. */
export function defaultSingers(m: Pick<MicManager, "fixedSingers" | "players">): Singer[] {
  return knownSingers(m) ?? toSingers(m.players().filter((p) => p.connected));
}
