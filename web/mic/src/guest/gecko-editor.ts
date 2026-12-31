// "Your gecko": the sheet where the guest chooses how their gecko looks. Kept on this phone
// and sent to the game (identity.ts, mic.ts) once saved.
import { COLORS, geckoColor, PATTERN_COLORS, PATTERNS, randomAvatar } from "@ultragecko/pitch/gecko/avatar.ts";
import { GECKO_COLORS, geckoSvg, type GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";
import { guestGecko, setGuestGecko } from "../identity.ts";
import { h } from "./dom.ts";
import { closeSheet, openSheet } from "./sheet.ts";

const capital = (s: string) => s[0].toUpperCase() + s.slice(1);

export async function editGecko(): Promise<void> {
  // Only loaded here: the page itself shows other poses.
  const { art } = await import("@ultragecko/pitch/gecko/art/singing.ts");
  let gecko = guestGecko();
  const picture = h("div", "gecko-picture");
  /** Each choice, and whether it is the current one. */
  const choices: [HTMLButtonElement, () => boolean][] = [];

  const show = () => {
    // Safe as markup: a gecko only has the choices offered here.
    picture.innerHTML = geckoSvg(art, gecko);
    form.style.setProperty("--player", geckoColor(gecko));
    for (const [el, on] of choices) el.setAttribute(el.getAttribute("role") === "switch" ? "aria-checked" : "aria-pressed", String(on()));
  };
  const set = (to: Partial<GeckoAvatar>) => {
    gecko = { ...gecko, ...to };
    show();
  };
  const choice = (props: Record<string, string>, content: (Node | string)[], on: () => boolean, pick: () => void) => {
    const el = h("button", { type: "button", ...props, onclick: pick }, content);
    choices.push([el, on]);
    return el;
  };
  const swatch = (name: string, hex: string, on: () => boolean, pick: () => void) =>
    choice({ class: "swatch", style: `--swatch:${hex}`, "aria-label": name }, [], on, pick);
  const group = (label: string, cls: string, items: HTMLElement[]) =>
    h("div", { class: "gecko-group", role: "group", "aria-label": label }, h("p", {}, label), h("div", cls, items));

  const form = h(
    "form",
    "gecko-form",
    h(
      "div",
      "gecko-head",
      picture,
      h(
        "div",
        {},
        h("h2", "sheet-title", "Your gecko"),
        h("button", { type: "button", id: "gecko-shuffle", class: "secondary", onclick: () => set(randomAvatar()) }, "Shuffle"),
      ),
    ),
    group("Colour", "swatches", COLORS.map((c) => swatch(capital(c), GECKO_COLORS[c].line, () => gecko.color === c, () => set({ color: c })))),
    group(
      "Pattern",
      "patterns",
      PATTERNS.map((p) => choice({ class: "origin-chip" }, [capital(p)], () => gecko.pattern === p, () => set({ pattern: p }))),
    ),
    group("Pattern colour", "swatches many", PATTERN_COLORS.map((c) => swatch(c.name, c.hex, () => gecko.patternColor === c.hex, () => set({ patternColor: c.hex })))),
    choice(
      { class: "active-switch", role: "switch" },
      [h("span", {}, "Crest"), h("span", { class: "switch", "aria-hidden": "true" }, h("span", "switch-knob"))],
      () => gecko.crest,
      () => set({ crest: !gecko.crest }),
    ),
    h("div", "gecko-done", h("button", { type: "button", class: "secondary", "data-close": "" }, "Cancel"), h("button", { type: "submit", class: "primary" }, "Save")),
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    setGuestGecko(gecko);
    closeSheet();
  });
  show();
  openSheet(form);
}
