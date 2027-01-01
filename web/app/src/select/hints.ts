/**
 * Song select's footer: the key hints for where the keyboard is, and a quiet note at
 * their end when the shell found a newer release: a link to the releases page, or a restart
 * once the new version is downloaded (Ctrl+U or a click).
 */
import { shell, type UpdateState } from "../bridge";
import type { Action } from "../input";
import { settings } from "../settings";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import { key } from "../ui/keys";
import type { SelectZone } from "./state";
import type { ToolbarItem } from "./toolbar";

/** What the hints depend on. */
export interface HintState {
  filterOpen: boolean;
  zone: SelectZone;
  /** The focused toolbar item. */
  tool: ToolbarItem | undefined;
  query: string;
  filtered: boolean;
  focusIndex: number;
}

export class SelectFooter {
  private hints = h("div", "key-hint select-hints");
  /** "Update available: 0.2.0" (setUpdate); hidden while there is none. */
  private updateNote = h("button", { class: "update-note", tabindex: -1, hidden: true });
  private update: UpdateState | null = null;
  readonly el = h("footer", "select-foot", this.hints, this.updateNote);

  constructor() {
    this.updateNote.addEventListener("click", () => this.openUpdate());
  }

  /** Shows (or with null hides) the update note. */
  setUpdate(u: UpdateState | null): void {
    this.update = u;
    this.updateNote.hidden = !u;
    if (!u) {
      this.updateNote.replaceChildren();
      return;
    }
    const [text, title] = {
      available: [`Update available: ${u.latest}`, "Open the download page in your browser (Ctrl+U)"],
      downloading: [`Downloading ${u.latest}: ${u.percent ?? 0} %`, "It pauses while somebody sings"],
      ready: [`Restart to update to ${u.latest}`, "Restart now (Ctrl+U), or it is installed when you quit"],
    }[u.state];
    this.updateNote.title = title;
    this.updateNote.disabled = u.state === "downloading";
    this.updateNote.replaceChildren(h("span", "update-text", text), ...(u.state === "downloading" ? [] : [h("kbd", {}, "Ctrl U")]));
  }

  /** Ctrl+U (or a click on the note); refused when there is nothing to open or restart. */
  openUpdate(): boolean {
    if (!this.update || this.update.state === "downloading") {
      refuse();
      return true;
    }
    if (this.update.state === "ready") shell?.restartToUpdate?.();
    else shell?.openReleasePage?.();
    return true;
  }

  renderHints(s: HintState): void {
    const k = (keys: string, label: string, press?: Action) => key(keys, label, press);
    if (s.filterOpen) {
      // Only text: a click outside the panel closes it already.
      this.hints.replaceChildren(...k("↑↓", "Choose"), ...k("←→", "Change"), ...k("Ctrl F", "Done"), ...k("Esc", "Close"));
      return;
    }
    if (s.zone === "toolbar") {
      // Esc: the search, then the filters; then back to the selected song (none: to the search field).
      const esc = s.query
        ? k("Esc", "Clear search", "back")
        : s.filtered
          ? k("Esc", "All songs", "back")
          : s.focusIndex >= 0
            ? k("Esc", "Back to the songs", "back")
            : s.tool !== "search"
              ? k("Esc", "Search", "back")
              : [];
      if (s.tool === "search") {
        this.hints.replaceChildren(
          ...k("A–Z", "Search"),
          ...k("↓", s.focusIndex >= 0 ? "Back to the songs" : "Browse", "down"),
          ...k("←→", "Toolbar"),
          ...esc,
          ...k("Tab", "Sort", "tab"),
          ...k("Ctrl F", "Filter", "filter"),
          ...k("Ctrl R", "Random", "random"),
        );
        return;
      }
      this.hints.replaceChildren(...k("←→", "Choose"), ...k("Enter", "Open", "confirm"), ...k("A–Z", "Search"), ...esc);
      return;
    }
    this.hints.replaceChildren(
      ...k("↑↓←→", "Browse"),
      ...k("Enter", "Sing", "confirm"),
      // While searching (or filtering), how to get out of it comes first.
      ...(s.query ? k("Esc", "Clear search", "back") : s.filtered ? k("Esc", "All songs", "back") : k("A–Z", "Search")),
      ...k("Tab", "Sort", "tab"),
      ...k("Ctrl F", "Filter", "filter"),
      ...k("Ctrl R", "Random", "random"),
      ...k("Ctrl M", settings.value.previewMuted ? "Preview on" : "Mute preview", "mute"),
      h("kbd", {}, "Home"),
      " ",
      ...k("End", "First / last"),
      // Nothing left to clear: Esc goes to the toolbar from anywhere in the list.
      ...(s.query || s.filtered ? [] : k("Esc", "Menu", "back")),
    );
  }
}
