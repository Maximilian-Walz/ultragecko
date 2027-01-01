/**
 * Input abstraction. Screens never look at key codes: they receive `Action`s. Keyboard is
 * the only source today; a gamepad source only has to call `dispatch()` with the same
 * actions (D-pad -> up/down/left/right, A -> confirm, B -> back, Start -> menu).
 *
 * Text entry (type-to-search) is separate: printable keys are delivered as `text` events
 * so a screen can route them into a search field without a focused <input>.
 *
 * Shortcut scheme: plain printable keys always type (search, names), so commands never
 * use bare letters. Commands are named keys (arrows, Enter, Esc, Tab, Space where nothing
 * is typed, F-keys) or Ctrl+letter (Ctrl+R random song, Ctrl+M mute the preview, Ctrl+O
 * songs from one origin, Ctrl+D duets / no duets, Ctrl+T songs with one tag, Ctrl+F the filter panel, Ctrl+U open the download page of an available update; song queue:
 * Ctrl+A add, Ctrl+N sing next, Ctrl+L queue list; results: Ctrl+E something is wrong with the song). Other
 * Ctrl/Alt/Meta combinations are left to the shell (devtools, zoom).
 */

export type Action =
  | "up"
  | "down"
  | "left"
  | "right"
  | "pageUp"
  | "pageDown"
  | "home"
  | "end"
  | "confirm"
  | "back"
  | "menu"
  | "tab"
  | "backspace"
  | "debug"
  /** Song select: jump to a random song (Ctrl+R). */
  | "random"
  /** Song select: mute/unmute the preview (Ctrl+M). */
  | "mute"
  /** Song select: next origin filter (all → each origin → all; Ctrl+O). */
  | "origin"
  /** Song select: next duet filter (all → duets → no duets → all; Ctrl+D). */
  | "duet"
  /** Song select: next tag filter (all → each `#TAGS` keyword → all; Ctrl+T). */
  | "tag"
  /** Song select: open or close the filter panel (Ctrl+F). */
  | "filter"
  /** Song queue (queue/): add the focused song (Ctrl+A). */
  | "queueAdd"
  /** Song queue: sing the next queued song (Ctrl+N; song select and results). */
  | "queueNext"
  /** Song queue: open the queue list (Ctrl+L). */
  | "queueOpen"
  /** Results: something is wrong with the song (Ctrl+E). */
  | "flag"
  /** Song select: open the releases page when an update is available (Ctrl+U). */
  | "update";

export interface InputEvent {
  action?: Action;
  /** A printable character (type-to-search). */
  text?: string;
  /** Modifier for finer/faster adjustments (Shift on a keyboard). */
  fine: boolean;
  repeat: boolean;
}

export interface InputHandler {
  /** Returns true if the event was consumed. */
  handleInput(e: InputEvent): boolean;
  /**
   * Optional: a directional/confirm key was released (holding a key repeats `handleInput`
   * with `repeat: true`; this ends the hold). A gamepad source calls it on button up.
   */
  handleRelease?(action: Action): void;
}

const KEY_ACTIONS: Record<string, Action> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  PageUp: "pageUp",
  PageDown: "pageDown",
  Home: "home",
  End: "end",
  Enter: "confirm",
  NumpadEnter: "confirm",
  Escape: "back",
  Tab: "tab",
  Backspace: "backspace",
  F10: "menu",
  F3: "debug",
};

/** Ctrl+key commands (see the shortcut scheme above). */
const CTRL_ACTIONS: Record<string, Action> = {
  KeyR: "random",
  KeyM: "mute",
  KeyO: "origin",
  KeyD: "duet",
  KeyT: "tag",
  KeyF: "filter",
  KeyA: "queueAdd",
  KeyN: "queueNext",
  KeyL: "queueOpen",
  KeyU: "update",
  KeyE: "flag",
};

let target: InputHandler | null = null;
let handledHook: ((e: InputEvent) => void) | null = null;
let dispatching: InputEvent | null = null;

/** Routes input to `h` (the active screen). */
export function setInputTarget(h: InputHandler | null): void {
  target = h;
}

/** Called after a screen consumed an event (interface sounds). */
export function onHandled(fn: (e: InputEvent) => void): void {
  handledHook = fn;
}

export function dispatch(e: InputEvent): boolean {
  const outer = dispatching;
  dispatching = e;
  try {
    const done = target?.handleInput(e) ?? false;
    if (done) handledHook?.(e);
    return done;
  } finally {
    dispatching = outer;
  }
}

/** The input being handled right now (null outside `dispatch`, e.g. in a click handler). */
export function currentInput(): InputEvent | null {
  return dispatching;
}

export function dispatchRelease(action: Action): void {
  target?.handleRelease?.(action);
}

export function installKeyboard(): void {
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && CTRL_ACTIONS[e.code]) {
        // Consumed or not, never let Ctrl+R reload the game or Ctrl+M minimise it.
        e.preventDefault();
        dispatch({ action: CTRL_ACTIONS[e.code], fine: false, repeat: e.repeat });
        return;
      }
      if (e.ctrlKey || e.altKey || e.metaKey) return; // leave shortcuts (devtools, zoom) alone
      const action = KEY_ACTIONS[e.code] ?? KEY_ACTIONS[e.key];
      let ev: InputEvent | null = null;
      if (action) ev = { action, fine: e.shiftKey, repeat: e.repeat };
      else if (e.key.length === 1) ev = { text: e.key, fine: false, repeat: e.repeat };
      if (ev && dispatch(ev)) e.preventDefault();
      else if (action === "tab") e.preventDefault(); // never move DOM focus around
    },
    { capture: true },
  );
  window.addEventListener(
    "keyup",
    (e) => {
      const action = KEY_ACTIONS[e.code] ?? KEY_ACTIONS[e.key];
      if (action) dispatchRelease(action);
    },
    { capture: true },
  );
}
