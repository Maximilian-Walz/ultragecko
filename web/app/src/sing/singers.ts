/** Who sings the next song, as far as it is known without asking (settings `mics[].place`). */
import type { MicManager } from "../mics/manager";
import type { Player } from "../mics/types";
import { MAX_SINGERS } from "../settings";
import { UNSCORED_SINGER, type Singer } from "./players";

const toSinger = (p: Player, slot: number): Singer => ({ slot, key: p.key, name: p.name, gecko: p.gecko, difficulty: p.difficulty, cents: p.cents });

/**
 * The players who sing every song, when nobody else could join them (there is no other
 * connected player, or no place left); the unscored lane when no player is connected; null: ask.
 */
export function knownSingers(m: Pick<MicManager, "players">): Singer[] | null {
  const here = m.players().filter((p) => p.connected);
  if (!here.length) return [UNSCORED_SINGER];
  const always = here.filter((p) => p.place !== null).sort((a, b) => a.place! - b.place!);
  return always.length === here.length || always.length >= MAX_SINGERS ? always.map((p) => toSinger(p, p.place!)) : null;
}

/** Singers without asking: the known ones, else the first players of the list. */
export function defaultSingers(m: Pick<MicManager, "players">): Singer[] {
  return knownSingers(m) ?? m.players().filter((p) => p.connected).slice(0, MAX_SINGERS).map(toSinger);
}
