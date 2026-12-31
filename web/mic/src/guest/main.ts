// The phone page beyond the microphone: tabs (Microphone, Songs, Queue), the "now
// playing" header, joining the next song (join.ts) and live queue updates. The microphone (mic.ts) runs independently;
// switching tabs only hides sections, so it keeps streaming, keeps its wake lock and
// reconnects on its own.
import { exposeForAutomation } from "@ultragecko/pitch/automation.ts";
import { artistOf, shownTitle, type QueueView } from "@ultragecko/pitch/queue.ts";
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
  img: document.getElementById("seat-gecko") as HTMLImageElement,
  player: document.getElementById("seat-player")!,
  title: document.getElementById("seat-title")!,
  sub: document.getElementById("seat-sub")!,
};
let seatShown: number | null | undefined;

function renderSeat(v: QueueView | null): void {
  // The gecko of the song being sung, of the one joined, or (fixed singers) of every song.
  const player = v?.now_playing?.lanes.find((l) => l.mine)?.player ?? ((myPlace(v?.lineup) + 1) || (v?.you?.player ?? null));
  if (player === seatShown) return;
  seatShown = player;
  const root = document.documentElement;
  if (player === null) {
    seat.card.classList.add("unassigned");
    seat.card.style.removeProperty("--player");
    root.style.removeProperty("--player");
    seat.img.src = geckoOf(1).asleep;
    seat.player.hidden = true;
    seat.title.textContent = "You're not singing right now.";
    seat.sub.textContent = "Before each song this page asks who wants to sing.";
    seat.sub.hidden = false;
  } else {
    const g = geckoOf(player);
    seat.card.classList.remove("unassigned");
    seat.card.style.setProperty("--player", g.colorVar);
    root.style.setProperty("--player", g.colorVar);
    seat.img.src = g.idle;
    seat.player.textContent = `Player ${player}`;
    seat.player.hidden = false;
    seat.title.textContent = `You are the ${g.name}`;
    seat.sub.hidden = true;
  }
}
renderSeat(null);

store.subscribe((v) => renderSeat(v));
store.subscribe((v) => renderHeader(v, store.connected));
store.onConnection((c) => renderHeader(store.view, c));
store.start();

// Test and debugging hook.
exposeForAutomation("ugGuest", { store, showTab });
