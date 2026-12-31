// "Sing this song?": the card under the header, on every tab, while the game lets players
// join a song. Joining turns the microphone on first if it is off, or was
// switched off.
import { artistOf, shownTitle, type Lineup, type QueueView } from "@ultragecko/pitch/queue.ts";
import { micActive, micStarted, setMicActive, startMic } from "../mic.ts";
import { guestApi } from "./api.ts";
import { h } from "./dom.ts";
import { geckoOf } from "./geckos.ts";
import { askName, toast } from "./sheet.ts";
import { store } from "./store.ts";

/** How long the game may take to see this phone once its microphone is on. */
const CONNECT_MS = 8000;

const card = document.getElementById("join")!;
let busy = false;
let shown = "";

/** This phone's 0-based place in the line-up, or -1. */
export function myPlace(l: Lineup | undefined): number {
  return l?.places.findIndex((p) => p?.mine) ?? -1;
}

function render(v: QueueView | null): void {
  const l = v?.lineup;
  const mine = myPlace(l);
  const free = l?.places.filter((p) => !p).length ?? 0;
  // Only rebuilt when something in it changed: a tap must not lose its button.
  const key = JSON.stringify(l ? [l.id, mine, free, busy] : null);
  if (key === shown) return;
  shown = key;
  card.hidden = !l;
  if (!l) {
    card.replaceChildren();
    return;
  }
  const g = mine >= 0 ? geckoOf(mine + 1) : null;
  if (g) card.style.setProperty("--player", g.colorVar);
  else card.style.removeProperty("--player");
  card.classList.toggle("in", !!g);
  const text = g
    ? `You're in, you are the ${g.name}.`
    : free
      ? "Sing this song?"
      : "All places taken";
  const button =
    g || free
      ? h("button", { type: "button", id: "join-button", class: g ? "secondary" : "primary" }, busy ? "…" : g ? "Leave" : "Join")
      : null;
  if (button) {
    button.disabled = busy;
    button.addEventListener("click", () => void act(l, !g));
  }
  card.replaceChildren(
    ...[
      g ? h("img", { class: "join-gecko", src: g.idle, alt: "" }) : null,
      h(
        "div",
        "join-text",
        h("p", "join-song", h("span", "join-label", "Up next"), " ", h("b", {}, shownTitle(l.song)), l.song.artist ? ` · ${artistOf(l.song)}` : ""),
        h("p", { class: "join-state", "aria-live": "polite" }, text),
      ),
      button,
    ].filter((e) => e !== null),
  );
}

function setBusy(b: boolean): void {
  busy = b;
  render(store.view);
}

async function act(l: Lineup, join: boolean): Promise<void> {
  if (busy) return;
  setBusy(true);
  try {
    if (join && !micStarted()) {
      if (!(await askName(false, "So everyone sees who is singing."))) return;
      await startMic();
    } else if (join && !micActive()) await setMicActive(true);
    if (join) {
      // The game has to see this phone's microphone as a player first.
      await store.waitFor((v) => v.lineup?.id !== l.id || v.lineup.can_join, CONNECT_MS);
      const now = store.view?.lineup;
      if (now?.id === l.id && !now.can_join) throw new Error("The game doesn't hear this phone yet. Try again.");
    }
    store.set(await guestApi.join(l.id, join));
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    toast(m.charAt(0).toUpperCase() + m.slice(1), "error");
  } finally {
    setBusy(false);
  }
}

store.subscribe(render);
