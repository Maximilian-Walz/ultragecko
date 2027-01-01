/**
 * Song select's footer: the key hints for where the keyboard is, and a quiet "Update
 * available" note at their end when the shell found a newer release (Ctrl+U or a click
 * opens the releases page).
 */
import { shell, type UpdateInfo } from "../bridge";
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
  private updateNote = h("button", { class: "update-note", tabindex: -1, hidden: true, title: "Open the download page in your browser (Ctrl+U)" });
  readonly el = h("footer", "select-foot", this.hints, this.updateNote);

  constructor() {
    this.updateNote.addEventListener("click", () => this.openUpdate());
  }

  /** Shows (or with null hides) the "Update available" note. */
  setUpdate(u: UpdateInfo | null): void {
    this.updateNote.hidden = !u;
    this.updateNote.replaceChildren(...(u ? [h("span", "update-text", `Update available: ${u.latest}`), h("kbd", {}, "Ctrl U")] : []));
  }

  /** Ctrl+U (or a click on the note); refused when no update is shown. */
  openUpdate(): boolean {
    if (this.updateNote.hidden) {
      refuse();
      return true;
    }
    shell?.openReleasePage?.();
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
