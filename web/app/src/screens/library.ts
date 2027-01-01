/**
 * Library overview (Settings → Library overview): what guests asked for, which songs somebody
 * flagged while singing, and which need attention, sorted by what it means for singing and not by the technical kind of problem.
 * Nothing here changes a song: Enter shows its file in the file manager.
 */
import type { ProblemEntry, UnreadableFile } from "@ultragecko/pitch/api-types.ts";
import { artistOf, FLAG_REASONS, shownTitle, type FlagReport, type SongFlag, type SongRequest } from "@ultragecko/pitch/queue.ts";
import { api, ApiError, type ProblemFilter } from "../api";
import { shell } from "../bridge";
import type { InputEvent } from "../input";
import { scanning } from "../library";
import { plural, reasons } from "../library-problems";
import { queue } from "../queue";
import type { SoundName } from "../theme/sfx";
import { refuse } from "../theme/ui-sounds";
import { formatTime, h } from "../ui/dom";
import { backButton, key } from "../ui/keys";
import type { Screen } from "./screen";

type Row = { kind: "request"; request: SongRequest } | { kind: "flag"; flag: SongFlag } | { kind: "song"; song: ProblemEntry } | { kind: "file"; file: UnreadableFile };

interface Tab {
  label: string;
  /** What the list shows and what to do about it. */
  about: string;
  /** Nothing to show. */
  none: string;
  /** "requests", "flags": kept with the song queue, ticked off by hand. */
  filter: ProblemFilter | "requests" | "flags";
}

export const TABS: readonly Tab[] = [
  {
    label: "Requested",
    about: "Songs guests asked for on their phones that are not in the library, most wanted first. A request goes away by itself once the song is there.",
    none: "No open requests. Guests can ask for a song on their phone when the search does not find it.",
    filter: "requests",
  },
  {
    label: "Flagged",
    about: "Songs somebody said something is wrong with: in the pause menu, on the results screen or on a phone. Tick one off once it is fixed.",
    none: "No flagged songs. If something is off while you sing, choose “Something's wrong” in the pause menu.",
    filter: "flags",
  },
  {
    label: "Can't be sung",
    about: "These songs are in the folder, but cannot be started.",
    none: "Every song can be sung.",
    filter: { filter: "unplayable" },
  },
  {
    label: "More than once",
    about: "The same song in several files; a duet, a live version or another language counts as a song of its own. Identical copies are listed only once when you choose a song; different ones all show up there.",
    none: "No song is there twice.",
    filter: { filter: "same_song" },
  },
  {
    label: "Missing pictures",
    about: "The song sings fine, but a cover, background or video its file names is not there.",
    none: "No cover, background or video is missing.",
    filter: { filter: "missing_media", playable: true },
  },
  {
    label: "Small faults",
    about: "Oddities in the song file. The game works around them, so these songs can be sung; look here if one seems off.",
    none: "No faults in the song files.",
    filter: { filter: "warnings", playable: true },
  },
];

const PAGE = 200;
/** Rows PageUp/PageDown move. */
const JUMP = 8;

interface List {
  rows: Row[];
  total: number | null;
  /** Songs asked for so far (the next page starts here). */
  loaded: number;
  /** Songs there are. */
  songs: number;
}

export class LibraryScreen implements Screen {
  readonly el: HTMLElement;
  private tab = 0;
  private index = 0;
  private lists: List[] = TABS.map(() => ({ rows: [], total: null, loaded: 0, songs: 0 }));
  private tabs: HTMLElement[];
  private list = h("ul", "library-rows glass-scroll");
  private side = h("aside", "library-side");
  private note = h("p", { class: "library-note", role: "status" });
  private state = h("span", "library-state");
  private unsub: (() => void) | null = null;
  private timer = 0;
  private mounted = false;
  private wasScanning = false;
  /** Counts reloads: answers to an earlier one are dropped. */
  private load = 0;
  private more = false;

  constructor(private readonly onBack: () => void) {
    this.tabs = TABS.map((t, i) => h("button", { class: "library-tab", type: "button", tabindex: -1, "data-sfx": "move", onclick: () => this.show(i) }, h("span", {}, t.label), h("span", "library-count")));
    this.el = h(
      "div",
      "screen library-overview",
      h("header", "screen-head", backButton(), h("h1", {}, "Library"), this.state),
      h("nav", "library-tabs", this.tabs),
      h("div", "library-body", this.list, this.side),
      this.note,
      h(
        "p",
        "key-hint",
        ...key("←→", "List"),
        ...key("↑↓", "Select"),
        ...key("Enter", "Show the file", "confirm"),
        ...key("Backspace", "Tick off", "backspace"),
        ...key("Ctrl R", "Rescan", "random"),
        ...key("Esc", "Back", "back"),
      ),
    );
  }

  mount(): void {
    this.mounted = true;
    // Songs that were added to the library since they were asked for.
    void queue.checkRequests().catch(() => {});
    this.unsub = queue.subscribe((v) => {
      const own = (rows: Row[]): List => ({ rows, total: rows.length, loaded: 0, songs: 0 });
      this.lists[TABS.findIndex((t) => t.filter === "requests")] = own(v.requests.map((request) => ({ kind: "request", request })));
      this.lists[TABS.findIndex((t) => t.filter === "flags")] = own((v.flags ?? []).map((flag) => ({ kind: "flag", flag })));
      this.render();
    });
    this.render();
    void this.reload();
    this.poll();
  }

  unmount(): void {
    this.mounted = false;
    clearTimeout(this.timer);
    this.unsub?.();
  }

  /** Follows a running scan; the lists are loaded again when it ends. */
  private poll(): void {
    void api
      .library()
      .then((lib) => {
        const now = scanning(lib);
        this.state.textContent = now ? "Scanning…" : plural(lib.songs ?? 0, "song");
        if (this.wasScanning && !now) {
          void queue.checkRequests().catch(() => {});
          void this.reload();
        }
        this.wasScanning = now;
      })
      .catch(() => {})
      .finally(() => {
        if (this.mounted) this.timer = window.setTimeout(() => this.poll(), this.wasScanning ? 400 : 2000);
      });
  }

  private async reload(): Promise<void> {
    const load = ++this.load;
    await Promise.all(
      TABS.map(async (t, i) => {
        if (typeof t.filter === "string") return;
        try {
          const p = await api.problems({ ...t.filter, limit: PAGE });
          if (load !== this.load || !this.mounted) return;
          const unreadable = t.filter.filter === "unplayable" ? p.unreadable : [];
          const files: Row[] = unreadable.map((file) => ({ kind: "file", file }));
          const songs: Row[] = p.items.map((song) => ({ kind: "song", song }));
          this.lists[i] = { rows: [...files, ...songs], total: p.total + files.length, loaded: p.items.length, songs: p.total };
        } catch (e) {
          if (load === this.load && this.mounted) this.say(`The list could not be loaded: ${e instanceof ApiError ? e.message : String(e)}`);
        }
      }),
    );
    if (load === this.load && this.mounted) this.render();
  }

  /** The next page, when the selection comes near the end of what is loaded. */
  private async loadMore(): Promise<void> {
    const [tab, load] = [this.tab, this.load];
    const [list, filter] = [this.lists[tab], TABS[tab].filter];
    if (this.more || typeof filter === "string" || list.loaded >= list.songs || this.index < list.rows.length - 2 * JUMP) return;
    this.more = true;
    try {
      const p = await api.problems({ ...filter, limit: PAGE, offset: list.loaded });
      if (load !== this.load || !this.mounted) return;
      list.rows.push(...p.items.map((song): Row => ({ kind: "song", song })));
      // An empty page: the library changed meanwhile, there is no more.
      list.loaded = p.items.length ? list.loaded + p.items.length : list.songs;
      if (tab === this.tab) this.render();
    } catch {
      // Tried again with the next key.
    } finally {
      this.more = false;
    }
  }

  private show(tab: number): void {
    this.tab = tab;
    this.index = 0;
    this.say("");
    this.render();
  }

  private say(text: string): void {
    this.note.textContent = text;
  }

  private get row(): Row | undefined {
    return this.lists[this.tab].rows[this.index];
  }

  private async showFile(): Promise<void> {
    const row = this.row;
    if (!row || row.kind === "request") return refuse();
    try {
      const at = row.kind === "song" ? row.song : row.kind === "file" ? row.file : null;
      const file = row.kind === "flag" ? await queue.flagFile(row.flag.id) : await api.songFile(at!.library_id, at!.path);
      if (shell?.showFile) shell.showFile(file);
      else this.say(file);
    } catch (e) {
      refuse();
      this.say(`The file cannot be shown: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async rescan(): Promise<void> {
    if (this.wasScanning) return refuse();
    try {
      await api.rescan();
      this.wasScanning = true;
      this.state.textContent = "Scanning…";
      this.say("");
    } catch (e) {
      this.say(`Rescan failed: ${e instanceof ApiError ? e.message : String(e)}`);
    }
  }

  private render(): void {
    const { rows, total } = this.lists[this.tab];
    this.index = Math.max(0, Math.min(this.index, rows.length - 1));
    this.tabs.forEach((t, i) => {
      const n = this.lists[i].total;
      t.classList.toggle("focused", i === this.tab);
      t.classList.toggle("nothing", n === 0);
      t.querySelector(".library-count")!.textContent = n === null ? "…" : n.toLocaleString("en");
    });
    this.list.replaceChildren(
      ...rows.map((row, i) => {
        const el = h("li", { class: i === this.index ? "library-row focused" : "library-row", "data-sfx": "focus", onclick: () => this.select(i) }, ...rowContent(row));
        if (row.kind !== "request") el.addEventListener("dblclick", () => void this.showFile());
        return el;
      }),
    );
    if (!rows.length) this.list.append(h("li", "library-none", total === null ? "Loading…" : TABS[this.tab].none));
    this.list.querySelector(".focused")?.scrollIntoView({ block: "nearest" });
    this.renderSide();
  }

  private renderSide(): void {
    const row = this.row;
    this.side.replaceChildren(h("p", "library-about", TABS[this.tab].about), ...(row ? details(row) : []));
    if (row && row.kind !== "request") {
      this.side.append(h("button", { class: "library-action", type: "button", tabindex: -1, "data-sfx": "confirm", onclick: () => void this.showFile() }, "Show the file"));
    }
    if (row?.kind === "request" || row?.kind === "flag") {
      this.side.append(h("button", { class: "library-action", type: "button", tabindex: -1, "data-sfx": "back", onclick: () => this.tickOff() }, "Tick off"));
    }
  }

  /** Only the selection moves: the rows stay (a list can be long). */
  private select(i: number): void {
    const n = this.lists[this.tab].rows.length;
    const to = Math.max(0, Math.min(n - 1, i));
    if (!n || to === this.index) return;
    this.list.children[this.index]?.classList.remove("focused");
    this.index = to;
    const el = this.list.children[to];
    el.classList.add("focused");
    el.scrollIntoView({ block: "nearest" });
    this.say("");
    this.renderSide();
    void this.loadMore();
  }

  private tickOff(): boolean {
    const row = this.row;
    if (row?.kind !== "request" && row?.kind !== "flag") {
      refuse();
      return false;
    }
    void (row.kind === "flag" ? queue.flagDone(row.flag.id) : queue.requestDone(row.request.id)).catch((e: unknown) => this.say(`That did not work: ${e instanceof Error ? e.message : String(e)}`));
    return true;
  }

  private sound: SoundName | null | undefined = undefined;
  inputSound(): SoundName | null | undefined {
    return this.sound;
  }

  handleInput(e: InputEvent): boolean {
    this.sound = undefined;
    switch (e.action) {
      case "left":
      case "right":
        this.show((this.tab + (e.action === "left" ? TABS.length - 1 : 1)) % TABS.length);
        return true;
      case "up":
        this.select(this.index - 1);
        return true;
      case "down":
        this.select(this.index + 1);
        return true;
      case "pageUp":
        this.select(this.index - JUMP);
        return true;
      case "pageDown":
        this.select(this.index + JUMP);
        return true;
      case "home":
        this.select(0);
        return true;
      case "end":
        this.select(Infinity);
        return true;
      case "confirm":
        void this.showFile();
        return true;
      case "backspace":
        this.sound = this.tickOff() ? "back" : null;
        return true;
      case "random": // Ctrl+R
        void this.rescan();
        return true;
      case "back":
      case "menu":
        this.onBack();
        return true;
      default:
        return false;
    }
  }
}

function rowContent(row: Row): HTMLElement[] {
  if (row.kind === "request") {
    const r = row.request;
    return [
      h("div", "library-row-text", h("p", "library-row-title", r.title), h("p", "library-row-meta", [r.artist, r.notes.map((n) => `“${n}”`).join("  ")].filter(Boolean).join(" · "))),
      h("span", "library-row-side", r.count > 1 ? `${r.count} guests` : r.added_by),
    ];
  }
  if (row.kind === "flag") {
    const { song, reports } = row.flag;
    const names = [...new Set(reports.map((r) => r.name).filter((n) => n !== null))];
    return [
      h("div", "library-row-text", h("p", "library-row-title", shownTitle(song)), h("p", "library-row-meta", `${artistOf(song)} · ${[...new Set(reports.map(reasonText))].join(", ")}`)),
      h("span", "library-row-side", names.length > 1 ? plural(names.length, "guest") : (names[0] ?? "")),
    ];
  }
  if (row.kind === "file") {
    return [h("div", "library-row-text", h("p", "library-row-title", row.file.path), h("p", "library-row-meta", "Cannot be read"))];
  }
  const s = row.song;
  return [
    h("div", "library-row-text", h("p", "library-row-title", s.title || s.path), h("p", "library-row-meta", s.artist)),
    ...(s.duplicate ? [h("span", "library-row-side", "identical copy")] : []),
  ];
}

/** "Ends too early", or a stand-in when nobody said what it is. */
function reasonText(r: FlagReport): string {
  return FLAG_REASONS.find(([reason]) => reason === r.reason)?.[1] ?? (r.note ? "Something else" : "No reason given");
}

/** "Anna, 1 Jan, at 3:05 in the song". */
function reportedBy(r: FlagReport): string {
  const day = new Date(r.flagged_at * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return [r.name ?? "On this computer", day, r.at_ms !== null ? `at ${formatTime(r.at_ms)} in the song` : ""].filter(Boolean).join(", ");
}

/** The side panel's text on the selected row. */
function details(row: Row): HTMLElement[] {
  if (row.kind === "request") {
    const r = row.request;
    return [
      h("h2", {}, r.title),
      ...(r.artist ? [h("p", "library-artist", r.artist)] : []),
      h("p", {}, r.count > 1 ? `${r.added_by} and ${plural(r.count - 1, "other guest")} asked for it.` : `${r.added_by} asked for it.`),
      ...r.notes.map((n) => h("p", "library-quote", `“${n}”`)),
    ];
  }
  if (row.kind === "flag") {
    const { song, reports } = row.flag;
    return [
      h("h2", {}, shownTitle(song)),
      h("p", "library-artist", artistOf(song)),
      h("ul", "library-reasons", reports.map((r) => h("li", {}, reasonText(r), r.note ? `: “${r.note}”` : "", h("span", "library-by", reportedBy(r))))),
    ];
  }
  if (row.kind === "file") return [h("h2", {}, "Cannot be read"), h("p", {}, row.file.message), h("p", "library-file", row.file.path)];
  const s = row.song;
  return [h("h2", {}, s.title || "No title"), h("p", "library-artist", s.artist), h("ul", "library-reasons", reasons(s).map((r) => h("li", {}, r))), h("p", "library-file", s.path)];
}
