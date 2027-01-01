/**
 * Key hints that can be clicked: a hint for one key does with the mouse what the key does
 * (through the same input dispatch, so a screen, its layers and its sounds need nothing of
 * their own), and a Back button for the head of a screen.
 */
import { dispatch, type Action } from "../input";
import { h } from "./dom";

/** What a click on the hint sends; a character is typed text (Space). */
type Press = Action | " ";

/** Runs `press` like its key; never takes the keyboard focus, so Enter stays the screen's. */
function keyButton(cls: string, press: Press, ...content: (HTMLElement | string)[]): HTMLElement {
  return h(
    "button",
    {
      class: cls,
      type: "button",
      tabindex: -1,
      "data-press": press === " " ? "space" : press,
      // The input sounds by its action.
      "data-sfx": "none",
      onmousedown: (e: Event) => e.preventDefault(),
      onclick: (e: Event) => {
        // Not also a click on what the hint is in (the queue card) or outside an open panel.
        e.stopPropagation();
        void dispatch(press === " " ? { text: " ", fine: false, repeat: false } : { action: press, fine: false, repeat: false });
      },
    },
    ...content,
  );
}

/** One hint: keys and what they do. Without `press` (↑↓, ←→, A–Z) it is only text. */
export function key(keys: string, label: string, press?: Press): (HTMLElement | string)[] {
  const content = [h("kbd", {}, keys), ` ${label}`];
  return press ? [keyButton("key-btn", press, ...content), "  "] : [...content, "  "];
}

/** ‹ Back, at the head of a screen. */
export function backButton(): HTMLElement {
  return keyButton("back-btn", "back", h("span", { "aria-hidden": "true" }, "‹"), " Back");
}

/** A large button with its key, e.g. "Enter Start song". */
export function goButton(keys: string, label: string, press: Press): HTMLElement {
  return keyButton("go-btn", press, h("kbd", {}, keys), ` ${label}`);
}
