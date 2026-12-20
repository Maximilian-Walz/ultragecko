// The four gecko mascots, one per player (same order and colours as the game).
import asleepCrested from "../assets/geckos/asleep-crested.webp";
import asleepDay from "../assets/geckos/asleep-day.webp";
import asleepLeopard from "../assets/geckos/asleep-leopard.webp";
import asleepTokay from "../assets/geckos/asleep-tokay.webp";
import idleCrested from "../assets/geckos/idle-crested.webp";
import idleDay from "../assets/geckos/idle-day.webp";
import idleLeopard from "../assets/geckos/idle-leopard.webp";
import idleTokay from "../assets/geckos/idle-tokay.webp";

export interface Gecko {
  /** "blue gecko", as in "You are the blue gecko". */
  name: string;
  /** CSS variable holding the player colour (mic.css). */
  colorVar: string;
  idle: string;
  asleep: string;
}

const GECKOS: Gecko[] = [
  { name: "blue gecko", colorVar: "var(--p1)", idle: idleTokay, asleep: asleepTokay },
  { name: "yellow gecko", colorVar: "var(--p2)", idle: idleLeopard, asleep: asleepLeopard },
  { name: "green gecko", colorVar: "var(--p3)", idle: idleDay, asleep: asleepDay },
  { name: "orange gecko", colorVar: "var(--p4)", idle: idleCrested, asleep: asleepCrested },
];

/** The gecko of a 1-based player number (players beyond four reuse them in order). */
export function geckoOf(player: number): Gecko {
  return GECKOS[(((Math.round(player) - 1) % GECKOS.length) + GECKOS.length) % GECKOS.length];
}
