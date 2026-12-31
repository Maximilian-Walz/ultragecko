// The phone page beyond the microphone: tabs (Microphone, Songs, Queue), the "now
// playing" header, joining the next song (join.ts) and live queue updates. The microphone
// (mic.ts) runs independently; switching tabs only hides sections, so it keeps streaming,
// keeps its wake lock and reconnects on its own.
import { exposeForAutomation } from "@ultragecko/pitch/automation.ts";
import { artistOf, shownTitle, type QueueView } from "@ultragecko/pitch/queue.ts";
import { gameActive, micActive, micStarted, onMicActive } from "../mic.ts";
import { h } from "./dom.ts";
import { geckoOf } from "./geckos.ts";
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
      sub = `You sing as the ${geckoOf(lane.player).name} (player ${lane.player})${lane.score !== null ? ` · ${lane.score.toLocaleString()} points` : ""}`;
    }
    else if (np.mine) sub = "Your song!";
    else if (np.added_by && !np.by_host) sub = `Added by ${np.added_by}`;
    else sub = "";
    parts.push(
      h("span", "now-label", "Now playing"),
      h("span", "now-song", h("b", {}, shownTitle(np.song)), np.song.artist ? ` · ${artistOf(np.song)}` : ""),
      sub
        ? h("span", lane ? { class: "now-sub mine", style: `--player:${geckoOf(lane.player).colorVar}` } : "now-sub", sub)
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

// ---------------------------------------------------------------- "You are the blue gecko"

const seat = {
  card: document.getElementById("seat")!,
  geckos: document.getElementById("seat-geckos")!,
  player: document.getElementById("seat-player")!,
  title: document.getElementById("seat-title")!,
  sub: document.getElementById("seat-sub")!,
};
let seatShown = "";

function renderSeat(v: QueueView | null): void {
  const off = micStarted() && !micActive();
  // The gecko of the song being sung, of the one joined, or of every song ("Always sings").
  const player = off ? null : (v?.now_playing?.lanes.find((l) => l.mine)?.player ?? ((myPlace(v?.lineup) + 1) || (v?.you?.player ?? null)));
  const on = !off && micActive();
  const key = `${player} ${off} ${on}`;
  if (key === seatShown) return;
  seatShown = key;
  const root = document.documentElement;
  const g = player === null ? null : geckoOf(player);
  seat.card.classList.toggle("unassigned", !g);
  seat.card.classList.toggle("on", on);
  if (g) {
    seat.card.style.setProperty("--player", g.colorVar);
    root.style.setProperty("--player", g.colorVar);
  } else {
    seat.card.style.removeProperty("--player");
    root.style.removeProperty("--player");
  }
  // Its own gecko; waiting for a song: all four, awake while the microphone is on.
  const pictures = g ? [g.idle] : [1, 2, 3, 4].map((n) => (on ? geckoOf(n).idle : geckoOf(n).asleep));
  seat.geckos.replaceChildren(...pictures.map((src) => h("img", { src, alt: "" })));
  seat.player.textContent = g ? `Player ${player}` : "";
  seat.player.hidden = !g;
  seat.sub.hidden = !!g;
  if (g) seat.title.textContent = `You are the ${g.name}`;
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

store.subscribe((v) => gameActive(v?.you?.active));
store.subscribe((v) => renderSeat(v));
store.subscribe((v) => renderHeader(v, store.connected));
store.onConnection((c) => renderHeader(store.view, c));
store.start();

// Test and debugging hook.
exposeForAutomation("ugGuest", { store, showTab });
