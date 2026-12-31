// The phone page beyond the microphone: tabs (Microphone, Songs, Queue), the "now
// playing" header, joining the next song (join.ts) and live queue updates. The microphone
// (mic.ts) runs independently; switching tabs only hides sections, so it keeps streaming,
// keeps its wake lock and reconnects on its own.
import { exposeForAutomation } from "@ultragecko/pitch/automation.ts";
import { geckoColor, geckoName } from "@ultragecko/pitch/gecko/avatar.ts";
import { geckoPicture } from "@ultragecko/pitch/gecko/picture.ts";
import { artistOf, shownTitle, type QueueView } from "@ultragecko/pitch/queue.ts";
import { guestGecko, onGeckoChange, onNameChange } from "../identity.ts";
import { gameActive, micActive, micStarted, onMicActive } from "../mic.ts";
import { h } from "./dom.ts";
import { editGecko } from "./gecko-editor.ts";
import { myPlace } from "./join.ts";
import { QueueTab } from "./queue-tab.ts";
import { closeSheet, sheetOpen } from "./sheet.ts";
import { SongsTab } from "./songs.ts";
import { store } from "./store.ts";

type Tab = "mic" | "songs" | "queue";
const TABS: Tab[] = ["mic", "songs", "queue"];

const songs = new SongsTab();
new QueueTab();

const scrollPos = new Map<Tab, number>();
let current: Tab | null = null;

function tabFromHash(): Tab {
  const t = location.hash.slice(1) as Tab;
  return TABS.includes(t) ? t : "mic";
}

function showTab(tab: Tab): void {
  if (tab === current) return;
  if (current) scrollPos.set(current, window.scrollY);
  current = tab;
  for (const s of document.querySelectorAll<HTMLElement>("section.tab")) s.hidden = s.dataset.tab !== tab;
  for (const a of document.querySelectorAll<HTMLElement>(".tabbar a")) {
    if (a.dataset.tab === tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  if (tab === "songs") songs.show();
  window.scrollTo({ top: scrollPos.get(tab) ?? 0 });
}

window.addEventListener("hashchange", () => {
  if (sheetOpen()) closeSheet();
  showTab(tabFromHash());
});
showTab(tabFromHash());

// ---------------------------------------------------------------- now playing header

const header = document.getElementById("now")!;

function renderHeader(v: QueueView | null, connected: boolean): void {
  const np = v?.now_playing;
  const parts: (HTMLElement | null)[] = [];
  if (np) {
    const lane = np.lanes.find((l) => l.mine);
    let sub: string;
    if (lane) {
      sub = `You sing as the ${geckoName(guestGecko())} (player ${lane.player})${lane.score !== null ? ` · ${lane.score.toLocaleString()} points` : ""}`;
    }
    else if (np.mine) sub = "Your song!";
    else if (np.added_by && !np.by_host) sub = `Added by ${np.added_by}`;
    else sub = "";
    parts.push(
      h("span", "now-label", "Now playing"),
      h("span", "now-song", h("b", {}, shownTitle(np.song)), np.song.artist ? ` · ${artistOf(np.song)}` : ""),
      sub
        ? h("span", lane ? { class: "now-sub mine", style: `--player:${geckoColor(guestGecko())}` } : "now-sub", sub)
        : null,
    );
  } else {
    const n = v?.entries.length ?? 0;
    parts.push(
      wordmark(),
      v ? h("span", "now-sub", n ? `${n} ${n === 1 ? "song" : "songs"} in the queue` : "Pick a song and add it to the queue") : null,
    );
  }
  if (!connected && v) parts.push(h("span", "now-offline", "Reconnecting…"));
  header.classList.toggle("playing", !!np);
  header.replaceChildren(...parts.filter((p): p is HTMLElement => p !== null));
}

function wordmark(): HTMLElement {
  return h("span", { class: "now-brand", "aria-label": "ultragecko" }, h("span", "wm-ultra", "ultra"), h("span", "wm-gecko", "gecko"));
}

// ---------------------------------------------------------------- the guest's gecko: "You are the blue gecko"

const seat = {
  card: document.getElementById("seat")!,
  gecko: document.getElementById("seat-gecko")!,
  player: document.getElementById("seat-player")!,
  title: document.getElementById("seat-title")!,
  sub: document.getElementById("seat-sub")!,
};
/** Until a name was entered, the gecko follows what is typed. */
const nameInput = document.getElementById("name") as HTMLInputElement;
let seatShown = "";

function renderSeat(v: QueueView | null): void {
  const off = micStarted() && !micActive();
  // The place in the song being sung, in the one joined, or in every song ("Always sings").
  const player = off ? null : (v?.now_playing?.lanes.find((l) => l.mine)?.player ?? ((myPlace(v?.lineup) + 1) || (v?.you?.player ?? null)));
  const on = !off && micActive();
  const gecko = guestGecko(nameInput.value);
  const key = JSON.stringify([player, off, on, gecko]);
  if (key === seatShown) return;
  seatShown = key;
  const color = geckoColor(gecko);
  seat.card.classList.toggle("unassigned", player === null);
  seat.card.classList.toggle("on", on);
  seat.card.style.setProperty("--player", color);
  // The whole page takes the colour while singing.
  if (player === null) document.documentElement.style.removeProperty("--player");
  else document.documentElement.style.setProperty("--player", color);
  // Awake while the microphone is on.
  seat.gecko.replaceChildren(geckoPicture(on || player !== null ? "idle" : "asleep", gecko));
  seat.player.textContent = player === null ? "" : `Player ${player}`;
  seat.player.hidden = player === null;
  seat.sub.hidden = player !== null;
  if (player !== null) seat.title.textContent = `You are the ${geckoName(gecko)}`;
  else if (off) {
    seat.title.textContent = "Your microphone is off.";
    seat.sub.textContent = "Nothing is recorded or sent. Switch it on to sing.";
  } else if (on) {
    seat.title.textContent = "You're in the game!";
    seat.sub.textContent = "Before each song this page asks who wants to sing.";
  } else {
    seat.title.textContent = "You're not singing right now.";
    seat.sub.textContent = "Before each song this page asks who wants to sing.";
  }
}
renderSeat(null);
onMicActive(() => renderSeat(store.view));
onNameChange(() => renderSeat(store.view));
onGeckoChange(() => {
  renderSeat(store.view);
  renderHeader(store.view, store.connected);
});
let typing = 0;
nameInput.addEventListener("input", () => {
  clearTimeout(typing);
  typing = window.setTimeout(() => renderSeat(store.view), 250);
});
for (const id of ["seat-gecko", "seat-edit"]) document.getElementById(id)!.addEventListener("click", () => void editGecko());

store.subscribe((v) => gameActive(v?.you?.active));
store.subscribe((v) => renderSeat(v));
store.subscribe((v) => renderHeader(v, store.connected));
store.onConnection((c) => renderHeader(store.view, c));
store.start();

// Test and debugging hook.
exposeForAutomation("ugGuest", { store, showTab });
