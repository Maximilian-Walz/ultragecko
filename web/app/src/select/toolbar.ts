/**
 * Song select's toolbar: the wordmark, search field, sort, random, the Filter control
 * (select/filters.ts), the song count, preview sound, microphones, settings and quit.
 * The screen owns which item is focused and what the buttons do.
 */
import { settings } from "../settings";
import { h } from "../ui/dom";
import type { SongFilters } from "./filters";
import { icon } from "./icons";

export const TOOLBAR = ["search", "sort", "random", "filter", "preview", "mics", "settings", "quit"] as const;
export type ToolbarItem = (typeof TOOLBAR)[number];

/** What clicks on the toolbar do. */
export interface ToolbarActions {
  search(): void;
  clearSearch(): void;
  sort(): void;
  filter(): void;
  random(): void;
  preview(): void;
  mics(): void;
  settings(): void;
  quit(): void;
}

export class SelectToolbar {
  private searchText = h("span", "search-text");
  private searchClear = h(
    "span",
    { class: "search-clear", title: "Clear search (Esc)" },
    h("kbd", {}, "Esc"),
    h("span", "search-clear-x", "×"),
  );
  private searchBox = h("div", "tool search", icon("search"), this.searchText, this.searchClear);
  private sortBtn = h("div", "tool sort");
  private randomBtn = h("div", { class: "tool random", title: "Random song (Ctrl+R)" }, icon("random"), "Random");
  private previewLabel = h("span", {});
  private previewIcon = icon("sound");
  private previewBtn = h("div", { class: "tool preview-toggle", title: "Preview sound on/off (Ctrl+M)" }, this.previewIcon, this.previewLabel);
  private micsBtn = h("div", "tool", icon("mic"), "Microphones");
  private settingsBtn = h("div", "tool", icon("settings"), "Settings");
  private quitBtn = h("div", "tool quiet", "Quit");
  readonly countEl = h("span", "song-count");
  readonly el: HTMLElement;
  private tools: Record<ToolbarItem, HTMLElement>;

  constructor(filters: SongFilters, a: ToolbarActions) {
    // Click sounds (theme/ui-sounds.ts): as the same action by key.
    this.searchBox.dataset.sfx = "move";
    this.searchClear.dataset.sfx = "back";
    this.randomBtn.dataset.sfx = "random";
    this.previewBtn.dataset.sfx = "move";
    for (const b of [this.sortBtn, filters.button, this.micsBtn, this.settingsBtn, this.quitBtn]) b.dataset.sfx = "confirm";
    this.searchBox.addEventListener("click", () => a.search());
    this.searchClear.addEventListener("click", (e) => {
      e.stopPropagation();
      a.clearSearch();
    });
    this.sortBtn.addEventListener("click", () => a.sort());
    filters.button.addEventListener("click", () => a.filter());
    this.randomBtn.addEventListener("click", () => a.random());
    this.previewBtn.addEventListener("click", () => a.preview());
    this.settingsBtn.addEventListener("click", () => a.settings());
    this.micsBtn.addEventListener("click", () => a.mics());
    this.quitBtn.addEventListener("click", () => a.quit());
    this.tools = {
      search: this.searchBox,
      sort: this.sortBtn,
      filter: filters.button,
      random: this.randomBtn,
      preview: this.previewBtn,
      mics: this.micsBtn,
      settings: this.settingsBtn,
      quit: this.quitBtn,
    };
    this.el = h(
      "header",
      "select-bar",
      h("div", "brand wordmark", h("span", "wm-ultra", "ultra"), h("span", "wm-gecko", "gecko")),
      this.searchBox,
      this.sortBtn,
      this.randomBtn,
      filters.anchor,
      // The count takes the rest of the row (it is the bar's spacer): see styles/song-select.css.
      this.countEl,
      this.previewBtn,
      this.micsBtn,
      this.settingsBtn,
      this.quitBtn,
    );
  }

  /** Marks the focused item (null: the keyboard is in the grid). */
  renderFocus(focused: ToolbarItem | undefined | null): void {
    for (const name of TOOLBAR) this.tools[name].classList.toggle("focused", focused === name);
  }

  /** The search text, the sort and the preview sound state. */
  renderLabels(query: string, sortLabel: string): void {
    this.searchText.textContent = query || "Type to search";
    this.searchBox.classList.toggle("empty", !query);
    this.searchBox.classList.toggle("active", !!query);
    this.sortBtn.textContent = `Sort: ${sortLabel}`;
    const muted = settings.value.previewMuted;
    this.previewLabel.textContent = muted ? "Preview off" : "Preview on";
    this.previewIcon.replaceWith((this.previewIcon = icon(muted ? "soundOff" : "sound")));
    this.previewBtn.classList.toggle("off", muted);
    this.previewBtn.setAttribute("aria-pressed", String(!muted));
  }

  /** Nothing playable to pick: the Random button shakes. */
  shakeRandom(): void {
    this.randomBtn.classList.remove("shake");
    void this.randomBtn.offsetWidth;
    this.randomBtn.classList.add("shake");
  }
}
