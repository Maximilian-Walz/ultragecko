// "Sing this song?": the card under the header, on every tab, while the game lets players
// join a song. Joining turns the microphone on first if it is off, or was
// switched off. Whoever queued the song is in already and only says that they are there; in
// a duet everyone who is in picks their part, still while the game asks who sings which.
import { geckoColor, geckoName } from "@ultragecko/pitch/gecko/avatar.ts";
import { geckoPicture } from "@ultragecko/pitch/gecko/picture.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import { artistOf, shownTitle, type Lineup, type QueueSong, type QueueView } from "@ultragecko/pitch/queue.ts";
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
  // The song is about to start, and the game asks who sings which part.
  const asked = l ? undefined : v?.now_playing?.parts;
  const g = mine >= 0 || asked?.mine !== undefined ? guestGecko() : null;
  const key = JSON.stringify(l ? [l.id, mine, free, waiting, part, busy, g] : asked && g ? [asked, busy, g] : null);
  if (key === shown) return;
  shown = key;
  if (asked && g) {
    showCard(v!.now_playing!.song, "Starting", g, "Which part do you sing?", voiceButtons(asked.voices, asked.mine ?? null, (i) => void choosePart(i)));
    return;
  }
  card.hidden = !l;
  if (!l) {
    card.replaceChildren();
    return;
  }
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
  const voices = g && l.voices.length > 1 ? voiceButtons(l.voices, part, (i) => void act(l, true, i)) : null;
  showCard(
    l.song,
    "Up next",
    g,
    text,
    ...[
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

function showCard(song: QueueSong, label: string, g: GeckoAvatar | null, text: string, ...controls: HTMLElement[]): void {
  card.hidden = false;
  if (g) card.style.setProperty("--player", geckoColor(g));
  else card.style.removeProperty("--player");
  card.classList.toggle("in", !!g);
  card.replaceChildren(
    ...(g ? [geckoPicture("idle", g, "join-gecko")] : []),
    h(
      "div",
      "join-text",
      h("p", "join-song", h("span", "join-label", label), " ", h("b", {}, shownTitle(song)), song.artist ? ` · ${artistOf(song)}` : ""),
      h("p", { class: "join-state", "aria-live": "polite" }, text),
    ),
    ...controls,
  );
}

/** A duet's voices to choose from (`chosen`: 0-based, null: none yet). */
function voiceButtons(voices: string[], chosen: number | null, choose: (i: number) => void): HTMLElement {
  return h(
    "div",
    { class: "join-voices", role: "group", "aria-label": "Your part" },
    h("span", {}, "Your part:"),
    voices.map((name, i) => {
      const b = h("button", { type: "button", class: "origin-chip", "aria-pressed": String(chosen === i), disabled: busy }, name);
      b.addEventListener("click", () => choose(i));
      return b;
    }),
  );
}

async function choosePart(part: number): Promise<void> {
  if (busy) return;
  setBusy(true);
  try {
    store.set(await guestApi.part(part));
  } catch (e) {
    fail(e);
  } finally {
    setBusy(false);
  }
}

function fail(e: unknown): void {
  const m = e instanceof Error ? e.message : String(e);
  toast(m.charAt(0).toUpperCase() + m.slice(1), "error");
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
    fail(e);
  } finally {
    setBusy(false);
  }
}

store.subscribe(render);
onGeckoChange(() => render(store.view));
