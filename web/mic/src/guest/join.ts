// "Sing this song?": the card under the header, on every tab, while the game lets players
// join a song. Joining turns the microphone on first if it is off, or was
// switched off. Whoever queued the song is in already and only says that they are there; in
// a duet everyone who is in picks their part.
import { geckoColor, geckoName } from "@ultragecko/pitch/gecko/avatar.ts";
import { geckoPicture } from "@ultragecko/pitch/gecko/picture.ts";
import { artistOf, shownTitle, type Lineup, type QueueView } from "@ultragecko/pitch/queue.ts";
import { guestGecko, onGeckoChange } from "../identity.ts";
import { micActive, micStarted, setMicActive, startMic } from "../mic.ts";
import { guestApi } from "./api.ts";
import { h } from "./dom.ts";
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
  // Put in because they queued the song: they still say whether they are there.
  const waiting = !!l?.places[mine]?.waiting;
  const part = l?.places[mine]?.part ?? null;
  // Only rebuilt when something in it changed: a tap must not lose its button.
  const g = mine >= 0 ? guestGecko() : null;
  const key = JSON.stringify(l ? [l.id, mine, free, waiting, part, busy, g] : null);
  if (key === shown) return;
  shown = key;
  card.hidden = !l;
  if (!l) {
    card.replaceChildren();
    return;
  }
  if (g) card.style.setProperty("--player", geckoColor(g));
  else card.style.removeProperty("--player");
  card.classList.toggle("in", !!g);
  const text = waiting
    ? "Your song! You're singing it."
    : g
      ? `You're in, you are the ${geckoName(g)}.`
      : free
        ? "Sing this song?"
        : "All places taken";
  const button = (id: string, label: string, primary: boolean, tap: () => void) => {
    const b = h("button", { type: "button", id, class: primary ? "primary" : "secondary", disabled: busy }, label);
    b.addEventListener("click", tap);
    return b;
  };
  const voices =
    g && l.voices.length > 1
      ? h(
          "div",
          { class: "join-voices", role: "group", "aria-label": "Your part" },
          h("span", {}, "Your part:"),
          l.voices.map((name, i) => {
            const b = h("button", { type: "button", class: "origin-chip", "aria-pressed": String(part === i), disabled: busy }, name);
            b.addEventListener("click", () => void act(l, true, i));
            return b;
          }),
        )
      : null;
  card.replaceChildren(
    ...[
      g ? geckoPicture("idle", g, "join-gecko") : null,
      h(
        "div",
        "join-text",
        h("p", "join-song", h("span", "join-label", "Up next"), " ", h("b", {}, shownTitle(l.song)), l.song.artist ? ` · ${artistOf(l.song)}` : ""),
        h("p", { class: "join-state", "aria-live": "polite" }, text),
      ),
      g
        ? h(
            "div",
            "join-buttons",
            waiting ? button("join-ready", busy ? "…" : "I'm ready", true, () => void act(l, true)) : null,
            button("join-button", busy && !waiting ? "…" : "Leave", false, () => void act(l, false)),
          )
        : null,
      !g && free ? button("join-button", busy ? "…" : "Join", true, () => void act(l, true)) : null,
      voices,
    ].filter((e) => e !== null),
  );
}

function setBusy(b: boolean): void {
  busy = b;
  render(store.view);
}

async function act(l: Lineup, join: boolean, part?: number): Promise<void> {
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
    store.set(await guestApi.join(l.id, join, part));
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    toast(m.charAt(0).toUpperCase() + m.slice(1), "error");
  } finally {
    setBusy(false);
  }
}

store.subscribe(render);
onGeckoChange(() => render(store.view));
