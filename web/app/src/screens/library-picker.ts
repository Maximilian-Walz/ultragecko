/**
 * "Choose your song folder": shown at start when no song folder is set yet, or when the saved
 * one cannot be opened (an external drive not connected, a synced folder not there yet). Also
 * when a chosen folder turned out to have no songs.
 *
 * Keys: ↑/↓ (or ←/→) pick a choice, Enter runs it, Esc quits. Mouse: click a choice.
 */
import { api, ApiError, type LibraryInfo } from "../api";
import type { InputEvent } from "../input";
import { chooseFolder, FOLDER_HINT } from "../library";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import { key } from "../ui/keys";
import type { Screen } from "./screen";

interface Choice {
  label: string;
  run(): void;
}

export interface LibraryPickerCallbacks {
  /** The library is open and has songs (or is still finding them). */
  onReady(): void;
  onQuit(): void;
}

export class LibraryPickerScreen implements Screen {
  readonly el: HTMLElement;
  private readonly problem = h("div", "library-problem");
  private readonly status = h("p", "library-status");
  private readonly list = h("ul", "menu-list library-choices");
  private choices: Choice[] = [];
  private index = 0;
  private busy = false;
  /** The last folder chosen was refused (not there, not a folder, unreadable). */
  private refused: string | null = null;
  private pollTimer = 0;
  private mounted = false;

  constructor(
    private info: LibraryInfo,
    private readonly cb: LibraryPickerCallbacks,
  ) {
    this.el = h(
      "div",
      "screen library",
      h(
        "div",
        "library-panel",
        h("div", "wordmark library-mark", h("span", "wm-ultra", "ultra"), h("span", "wm-gecko", "gecko")),
        h("h1", "library-title", "Choose your song folder"),
        h("p", "library-lead", FOLDER_HINT),
        this.problem,
        this.status,
        this.list,
        h("p", "key-hint", ...key("↑↓", "Select"), ...key("Enter", "OK", "confirm"), ...key("Esc", "Quit", "back")),
      ),
    );
  }

  mount(): void {
    this.mounted = true;
    this.render();
  }

  unmount(): void {
    this.mounted = false;
    clearTimeout(this.pollTimer);
  }

  /** What went wrong, for the box above the choices (null: nothing). */
  private problemText(): { title: string; text: string; path: string | null } | null {
    const i = this.info;
    if (this.refused) return { title: "Can't use that folder", text: this.refused, path: null };
    if (i.status === "unavailable") {
      // The server's reason names the folder.
      return { title: "Can't open your song folder", text: i.problem?.message ?? `The folder ${i.path ?? ""} cannot be opened.`, path: null };
    }
    if (i.status === "ready" && !i.scan?.running && i.scan?.last && (i.songs ?? 0) === 0) {
      return {
        title: "No songs in this folder",
        text: "Nothing with a song .txt was found in it. Pick the folder that holds your song folders.",
        path: i.path,
      };
    }
    return null;
  }

  private render(): void {
    const p = this.problemText();
    this.problem.replaceChildren(
      ...(p
        ? [h("h2", {}, p.title), h("p", "library-reason", p.text), ...(p.path ? [h("p", "library-path", p.path)] : [])]
        : []),
    );
    this.problem.hidden = !p;
    const choices: Choice[] = [];
    if (this.info.status === "unavailable") choices.push({ label: "Try again", run: () => void this.retry() });
    choices.push({ label: this.info.status === "not_configured" ? "Choose folder…" : "Choose another folder…", run: () => void this.choose() });
    choices.push({ label: "Quit", run: () => this.cb.onQuit() });
    const labels = choices.map((c) => c.label).join("|");
    if (labels !== this.choices.map((c) => c.label).join("|")) this.index = 0;
    this.choices = choices;
    this.list.replaceChildren(
      ...choices.map((c, i) =>
        h(
          "li",
          {
            class: `menu-item${i === this.index ? " focused" : ""}${this.busy ? " disabled" : ""}`,
            onclick: () => {
              this.index = i;
              this.activate();
            },
          },
          c.label,
        ),
      ),
    );
  }

  private setStatus(text: string): void {
    this.status.textContent = text;
    this.status.hidden = !text;
  }

  private activate(): void {
    if (this.busy) return refuse(); // a folder is being opened
    this.choices[this.index]?.run();
  }

  private async choose(): Promise<void> {
    const path = await chooseFolder(this.info.path);
    if (!path || !this.mounted) return;
    await this.work("Opening the folder…", () => api.setLibrary(path));
  }

  private async retry(): Promise<void> {
    await this.work("Trying again…", () => api.retryLibrary());
  }

  /** Runs a library request, then waits for songs (or shows why not). */
  private async work(label: string, request: () => Promise<LibraryInfo>): Promise<void> {
    this.busy = true;
    this.setStatus(label);
    this.render();
    this.refused = null;
    try {
      this.info = await request();
    } catch (e) {
      // The folder was refused: keep the screen, say why (and the refusal sound).
      refuse();
      this.refused = e instanceof ApiError ? e.message : String(e);
    }
    this.busy = false;
    this.setStatus("");
    this.render();
    if (this.info.status === "ready") this.waitForSongs();
    else if (!this.refused) refuse(); // tried again: still cannot be opened
  }

  /** The library is open: go on as soon as it has songs; stay if its scan finds none. */
  private waitForSongs(): void {
    clearTimeout(this.pollTimer);
    if (!this.mounted) return;
    const i = this.info;
    if ((i.songs ?? 0) > 0) {
      this.cb.onReady();
      return;
    }
    if (i.scan?.running || !i.scan?.last) {
      const found = i.scan?.files_found ?? 0;
      this.setStatus(found > 0 ? `Looking for songs… ${found.toLocaleString("en")} found` : "Looking for songs…");
    } else {
      this.setStatus("");
      this.render(); // "No songs in this folder"
      refuse();
      return;
    }
    this.pollTimer = window.setTimeout(() => {
      void api
        .library()
        .then((info) => {
          this.info = info;
          this.waitForSongs();
        })
        .catch(() => this.waitForSongs());
    }, 300);
  }

  handleInput(e: InputEvent): boolean {
    switch (e.action) {
      case "up":
      case "left":
        this.index = (this.index + this.choices.length - 1) % this.choices.length;
        this.render();
        return true;
      case "down":
      case "right":
      case "tab":
        this.index = (this.index + 1) % this.choices.length;
        this.render();
        return true;
      case "confirm":
        this.activate();
        return true;
      case "back":
        if (!this.busy) this.cb.onQuit();
        else refuse();
        return true;
      default:
        return false;
    }
  }
}
