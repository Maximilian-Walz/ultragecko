import type { InputEvent, InputHandler } from "../input";
import type { SoundName } from "../theme/sfx";

/** A full-window screen. The app shows exactly one at a time. */
export interface Screen extends InputHandler {
  readonly el: HTMLElement;
  /** Called after `el` was attached. */
  mount(): void;
  /** Called before `el` is detached; release media, timers and rAF loops here. */
  unmount(): void;
  handleInput(e: InputEvent): boolean;
  /**
   * Optional: the interface sound for the input just handled, when the usual one by action
   * (theme/ui-sounds.ts) does not fit; null: silent; undefined: the usual one.
   */
  inputSound?(e: InputEvent): SoundName | null | undefined;
  /** Preview screens play their own sounds for their keys and clicks (Esc still sounds). */
  readonly quietInput?: boolean;
}

/**
 * Input handling added to a screen from outside (the party queue's keys on song select, its
 * hand-off on results), so the screen itself knows nothing about it. Layers see input before
 * the screen, the latest added first; `unmounted` runs whenever the screen is unmounted.
 */
export interface InputLayer {
  handleInput(e: InputEvent): boolean;
  /** As `Screen.inputSound`, for input this layer handled. */
  inputSound?(e: InputEvent): SoundName | null | undefined;
  unmounted?(): void;
}

const layers = new WeakMap<Screen, InputLayer[]>();
/** The layer that handled the last input (null: the screen did, or nothing). */
let byLayer: InputLayer | null = null;

/** Who handled the last input on `screen`: one of its layers, else the screen itself. */
export function inputHandler(screen: Screen): Pick<Screen, "inputSound"> {
  return byLayer ?? screen;
}

export function addInputLayer(screen: Screen, layer: InputLayer): void {
  layers.set(screen, [layer, ...(layers.get(screen) ?? [])]);
}

/** The input handler for a shown screen: its layers, then the screen. */
export function screenInput(screen: Screen): InputHandler {
  return {
    handleInput: (e) => {
      byLayer = (layers.get(screen) ?? []).find((l) => l.handleInput(e)) ?? null;
      return !!byLayer || screen.handleInput(e);
    },
    handleRelease: (a) => screen.handleRelease?.(a),
  };
}

/** Unmounts a screen and tells its layers. */
export function unmountScreen(screen: Screen): void {
  for (const l of layers.get(screen) ?? []) l.unmounted?.();
  screen.unmount();
}
