/**
 * The help beside a list (settings, gecko editor, microphones): a text, and where a row has
 * several values to choose from, one entry for each with its name, the chosen one marked.
 */
import { h } from "./dom";

export interface TipOption {
  name: string;
  text: string;
  /** In use now. */
  on?: boolean;
}

/** Paragraphs and lists of options, in the order they are shown. */
export type Tip = string | readonly (string | readonly TipOption[])[];

export function showTip(el: HTMLElement, tip: Tip): void {
  const parts = typeof tip === "string" ? [tip] : tip;
  el.replaceChildren(
    ...parts.map((p) =>
      typeof p === "string"
        ? h("p", "tip-text", p)
        : h("ul", "tip-options", p.map((o) => h("li", `tip-option${o.on ? " on" : ""}`, h("strong", "tip-name", o.name), h("span", "tip-text", o.text)))),
    ),
  );
}

/** On and Off as options. */
export const onOff = (value: boolean, on: string, off: string): TipOption[] => [
  { name: "On", text: on, on: value },
  { name: "Off", text: off, on: !value },
];
