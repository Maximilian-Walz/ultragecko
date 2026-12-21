/**
 * Which interface sound (theme/sfx.ts) goes with what the player does, in one place for
 * every screen and overlay, so a new menu sounds like the others without code of its own:
 *
 * - keys: every input a screen (or one of its input layers) handled sounds by its action:
 *   ↑↓←→ / Page / Home / End / Tab / Ctrl+M / Ctrl+O tick ("move", also for changing a
 *   value), Enter and the commands ping ("confirm"), Esc pings lower ("back"), Ctrl+R
 *   "random". A screen or layer can choose another sound for an input it handled
 *   (`Screen.inputSound`, `InputLayer.inputSound`; e.g. Esc opening the sing screen's
 *   pause menu, Backspace removing a queue entry). Typing (search, names) is silent.
 * - mouse: a click sounds by the element clicked: the nearest `[data-sfx]`, button or
 *   menu row. `data-sfx` = a sound name, "focus" (rows a first click focuses and a second
 *   activates: "confirm" if already focused, else "move") or "none"; without it a ‹ ›
 *   arrow is "move" and other buttons / menu rows "confirm". `data-sfx-self` on an
 *   element sounds only for clicks on the element itself (a backdrop that closes).
 *
 * Sounds still obey the level setting and every block (singing, calibration). The
 * "connect" buzz is not an input sound: only the start splash, the sing title card and a
 * mic connecting use it.
 */
import { onHandled, type InputEvent } from "../input";
import { inputHandler, type Screen } from "../screens/screen";
import { sfx, type SoundName } from "./sfx";

/** The usual sound for a handled input, by its action (null: silent). */
export function actionSound(e: InputEvent): SoundName | null {
  switch (e.action) {
    case "up":
    case "down":
    case "left":
    case "right":
    case "pageUp":
    case "pageDown":
    case "home":
    case "end":
    case "tab":
    case "mute":
    case "origin":
      return "move";
    case "confirm":
    case "menu":
    case "queueAdd":
    case "queueNext":
    case "queueOpen":
    case "update":
      return "confirm";
    case "back":
      return "back";
    case "random":
      return "random";
    default:
      return null;
  }
}

const SOUNDS: readonly string[] = ["move", "confirm", "back", "random", "spark"] satisfies SoundName[];

/** The sound for a click on `target` (null: silent). */
export function clickSound(target: EventTarget | null, screen: Screen | null): SoundName | null {
  if (!(target instanceof Element)) return null;
  let name: string | undefined;
  const self = target instanceof HTMLElement ? target.dataset.sfxSelf : undefined;
  if (self) name = self;
  else {
    const el = target.closest<HTMLElement>("[data-sfx], button, .menu-item");
    if (!el || el.matches(":disabled, .disabled")) return null;
    name = el.dataset.sfx ?? (el.matches("button.arrow") ? "move" : "confirm");
    if (name === "focus") name = el.classList.contains("focused") ? "confirm" : "move";
  }
  if (!SOUNDS.includes(name)) return null;
  // Preview screens play their own sounds for their controls.
  if (screen?.quietInput && name !== "back") return null;
  return name as SoundName;
}

/** Plays the interface sounds for keys and clicks; `current`: the screen shown. */
export function installUiSounds(current: () => Screen | null): void {
  onHandled((e) => {
    const screen = current();
    if (screen?.quietInput && e.action !== "back") return;
    const own = screen ? inputHandler(screen).inputSound?.(e) : undefined;
    const name = own !== undefined ? own : actionSound(e);
    if (name) sfx.play(name, e.repeat);
  });
  // Capture: handlers that stop the click's propagation still sound. Decided before the
  // handler runs (a row's focus), played after it (a sound it blocks stays silent).
  window.addEventListener(
    "click",
    (e) => {
      const name = clickSound(e.target, current());
      if (name) window.setTimeout(() => sfx.play(name), 0);
    },
    true,
  );
}
