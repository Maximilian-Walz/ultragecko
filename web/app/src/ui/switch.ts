/** The picture of an on/off switch; whatever contains it takes the clicks and keys. */
import { h } from "./dom";

export function switchLook(on: boolean): HTMLElement {
  return h("span", { class: `switch${on ? " on" : ""}`, "aria-hidden": "true" }, h("span", "switch-knob"));
}
