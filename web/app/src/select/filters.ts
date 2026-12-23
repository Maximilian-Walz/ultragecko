/**
 * Song select's one "Filter" control (duets, tag, whose library). Idle it reads "Filter";
 * with filters on, their short names follow it. It opens a small panel with one row per
 * filter (‹ choice ›) and "Clear filters"; Ctrl+D / Ctrl+T / Ctrl+O cycle one filter each
 * without opening it. The screen fetches the list again when a filter changes.
 */
import { api, type OriginCount } from "../api";
import type { InputEvent } from "../input";
import { refuse } from "../theme/ui-sounds";
import { h } from "../ui/dom";
import { icon } from "./icons";

/** The filters (rows of the filter panel, in order). */
export type FilterKey = "duet" | "keyword" | "origin";
type FilterValue = string | boolean | null;
interface FilterChoice {
  value: FilterValue;
  /** In the panel ("Only duets"). */
  label: string;
  /** In the toolbar while active ("Duets"); none for "all". */
  short?: string;
}
interface FilterRow {
  key: FilterKey;
  label: string;
  choices: FilterChoice[];
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export interface FilterHost {
  /** A filter changed: the list is fetched again (a pending search is applied with it). */
  changed(): void;
  /** The panel (open, its focused row) or the choices changed: the toolbar is drawn again. */
  render(): void;
}

export class SongFilters {
  /** Origins in the library (whose collection songs came from); the filter needs two. */
  origins: OriginCount[] = [];
  /** `#TAGS` keywords in the library; empty: no tag filter. */
  keywords: OriginCount[] = [];
  /** Active origin filter, null: all songs. */
  origin: string | null = null;
  /** Duet filter: true only duets, false no duets, null all songs. */
  duet: boolean | null = null;
  /** Tag filter (a `#TAGS` keyword), null: all songs. */
  keyword: string | null = null;
  /** The filter panel is open, and its focused row. */
  open = false;
  private row = 0;

  /** ": Duets · Christmas" after the word "Filter" (only this part is cut short). */
  private label = h("span", "filter-label");
  readonly button = h(
    "div",
    { class: "tool filter", title: "Filter: duets, tags, whose library (Ctrl+F)" },
    icon("filter"),
    h("span", "filter-word", "Filter"),
    this.label,
  );
  private panel = h("div", { class: "filter-panel", hidden: true, role: "dialog", "aria-label": "Filter" });
  /** The control with its panel (in the toolbar). */
  readonly anchor = h("div", "filter-anchor", this.button, this.panel);

  constructor(private readonly host: FilterHost) {
    // A click anywhere else closes the panel (it sounds like Esc).
    this.panel.addEventListener("click", (e) => e.stopPropagation());
  }

  /** The song folder was changed: no filters, no choices. */
  reset(): void {
    this.origin = null;
    this.origins = [];
    this.duet = null;
    this.keyword = null;
    this.keywords = [];
  }

  /** Fetches the filter choices: origins and `#TAGS` keywords (rows exist only with choices). */
  load(): void {
    const same = (a: OriginCount[], b: OriginCount[]) => a.length === b.length && a.every((o, i) => o.value === b[i].value);
    void Promise.all([api.origins(), api.keywords()])
      .then(([origins, keywords]) => {
        if (same(origins, this.origins) && same(keywords, this.keywords)) return;
        this.origins = origins;
        this.keywords = keywords;
        // A filter whose choice is gone (or whose row is hidden now) is cleared.
        if (this.origin !== null && (origins.length < 2 || !origins.some((o) => o.value === this.origin))) this.set("origin", null);
        if (this.keyword !== null && !keywords.some((o) => o.value === this.keyword)) this.set("keyword", null);
        this.row = Math.min(this.row, this.rows().length);
        this.host.render();
      })
      .catch((e: unknown) => console.warn("filters", e));
  }

  /**
   * The filter panel's rows: duets always; the tag row only when the library has `#TAGS`;
   * "Library" (the origin: whose collection a song came from; not "Added by", which the
   * queue uses for who queued a song) only with two or more origins. "Clear filters" follows them.
   */
  private rows(): FilterRow[] {
    const rows: FilterRow[] = [
      {
        key: "duet",
        label: "Duets",
        choices: [
          { value: null, label: "All" },
          { value: true, label: "Only duets", short: "Duets" },
          { value: false, label: "No duets", short: "No duets" },
        ],
      },
    ];
    if (this.keywords.length) {
      rows.push({ key: "keyword", label: "Tag", choices: [{ value: null, label: "All" }, ...this.keywords.map((k) => ({ value: k.value, label: k.value, short: k.value }))] });
    }
    if (this.origins.length >= 2) {
      rows.push({
        key: "origin",
        label: "Library",
        choices: [{ value: null, label: "Everyone's" }, ...this.origins.map((o) => ({ value: o.value, label: o.value, short: `Library: ${o.value}` }))],
      });
    }
    return rows;
  }

  private value(key: FilterKey): FilterValue {
    return key === "duet" ? this.duet : key === "keyword" ? this.keyword : this.origin;
  }

  /** The active filters in panel order, as the toolbar shows them ("Duets", "Christmas", "Library: Juno"). */
  active(): string[] {
    return this.rows().flatMap((r) => {
      const v = this.value(r.key);
      return v === null ? [] : [r.choices.find((c) => c.value === v)?.short ?? String(v)];
    });
  }

  /** Whether any filter narrows the list (Esc clears them all, see the screen's handleInput). */
  filtered(): boolean {
    return this.origin !== null || this.duet !== null || this.keyword !== null;
  }

  private set(key: FilterKey, value: FilterValue): void {
    if (this.value(key) === value) return;
    if (key === "duet") this.duet = value as boolean | null;
    else if (key === "keyword") this.keyword = value as string | null;
    else this.origin = value as string | null;
    this.host.changed();
  }

  /**
   * Ctrl+D / Ctrl+T / Ctrl+O and ←→ in the panel: the next (or previous) choice of one
   * filter, wrapping to "all". Refused when the library has nothing to filter by.
   */
  cycle(key: FilterKey, dir: 1 | -1 = 1): void {
    const row = this.rows().find((r) => r.key === key);
    if (!row) {
      refuse(); // no tags / fewer than two origins: nothing to choose from
      return;
    }
    const n = row.choices.length;
    const i = Math.max(0, row.choices.findIndex((c) => c.value === this.value(key)));
    this.set(key, row.choices[(i + dir + n) % n].value);
  }

  /** Esc on the list (no search) and "Clear filters": every filter off in one step. */
  clear(): void {
    if (!this.filtered()) return;
    this.duet = null;
    this.keyword = null;
    this.origin = null;
    this.host.changed();
  }

  toggle(): void {
    if (this.open) this.close();
    else {
      this.open = true;
      this.row = 0;
      this.host.render();
    }
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.host.render();
  }

  /** The control (its label and state) and the panel. */
  render(): void {
    const active = this.active();
    this.label.textContent = active.length ? `: ${active.join(" · ")}` : "";
    this.button.title = active.length
      ? `Filter: ${active.join(" · ")} (Ctrl+F to change, Esc shows all songs)`
      : "Filter: duets, tags, whose library (Ctrl+F)";
    this.button.classList.toggle("active", active.length > 0);
    this.button.classList.toggle("open", this.open);
    this.renderPanel();
  }

  /** The panel: one row per filter (‹ choice ›) and "Clear filters". */
  private renderPanel(): void {
    this.panel.hidden = !this.open;
    if (!this.open) {
      this.panel.replaceChildren();
      return;
    }
    const rows = this.rows();
    this.row = clamp(this.row, 0, rows.length);
    const els = rows.map((r, i) => {
      const v = this.value(r.key);
      const choice = r.choices.find((c) => c.value === v) ?? r.choices[0];
      const arrow = (dir: 1 | -1) => {
        const b = h("button", { class: "arrow", tabindex: -1, "aria-label": dir < 0 ? "Previous" : "Next" }, dir < 0 ? "‹" : "›");
        b.addEventListener("click", () => {
          this.row = i;
          this.cycle(r.key, dir);
        });
        return b;
      };
      const row = h(
        "div",
        { class: `filter-row${i === this.row ? " focused" : ""}${v !== null ? " set" : ""}`, "data-key": r.key, "data-sfx": "move" },
        h("span", "filter-row-label", r.label),
        h("span", "filter-choice", arrow(-1), h("span", "filter-value", choice.label), arrow(1)),
      );
      row.addEventListener("click", () => {
        this.row = i;
        this.host.render();
      });
      return row;
    });
    const clear = h("div", { class: `filter-row clear${this.row === rows.length ? " focused" : ""}${this.filtered() ? "" : " disabled"}`, "data-sfx": "back" }, "Clear filters");
    clear.addEventListener("click", () => {
      this.row = rows.length;
      if (this.filtered()) this.clear();
      else this.host.render();
    });
    this.panel.replaceChildren(...els, clear);
  }

  /**
   * Keys while the panel is open: ↑↓ rows, ←→ (or Enter) change, Esc / Ctrl+F close.
   * null: not the panel's (the screen's own handling: shortcuts, typing).
   */
  input(e: InputEvent): boolean | null {
    const rows = this.rows();
    const row = rows[this.row];
    switch (e.action) {
      case "up":
        this.row = Math.max(0, this.row - 1);
        break;
      case "down":
        this.row = Math.min(rows.length, this.row + 1);
        break;
      case "left":
      case "right":
        if (row) this.cycle(row.key, e.action === "left" ? -1 : 1);
        else return true; // "Clear filters" has no choices: the cursor tick stays silent
        break;
      case "confirm":
        if (row) this.cycle(row.key);
        else if (this.filtered()) this.clear();
        else refuse();
        break;
      case "back":
      case "filter":
        this.close();
        return true;
      case "pageUp":
      case "pageDown":
      case "home":
      case "end":
      case "backspace":
        return true; // nothing to do in the panel (the list behind it stays)
      default:
        return null; // the screen's own handling (shortcuts, typing)
    }
    this.host.render();
    return true;
  }
}
