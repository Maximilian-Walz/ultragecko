import type { InputEvent, InputHandler } from "../input";

/** A full-window screen. The app shows exactly one at a time. */
export interface Screen extends InputHandler {
  readonly el: HTMLElement;
  /** Called after `el` was attached. */
  mount(): void;
  /** Called before `el` is detached; release media, timers and rAF loops here. */
  unmount(): void;
  handleInput(e: InputEvent): boolean;
}

/**
 * Input handling added to a screen from outside (the party queue's keys on song select, its
 * hand-off on results), so the screen itself knows nothing about it. Layers see input before
 * the screen, the latest added first; `unmounted` runs whenever the screen is unmounted.
 */
export interface InputLayer {
  handleInput(e: InputEvent): boolean;
  unmounted?(): void;
}

const layers = new WeakMap<Screen, InputLayer[]>();

export function addInputLayer(screen: Screen, layer: InputLayer): void {
  layers.set(screen, [layer, ...(layers.get(screen) ?? [])]);
}

/** The input handler for a shown screen: its layers, then the screen. */
export function screenInput(screen: Screen): InputHandler {
  return {
    handleInput: (e) => (layers.get(screen) ?? []).some((l) => l.handleInput(e)) || screen.handleInput(e),
    handleRelease: (a) => screen.handleRelease?.(a),
  };
}

/** Unmounts a screen and tells its layers. */
export function unmountScreen(screen: Screen): void {
  for (const l of layers.get(screen) ?? []) l.unmounted?.();
  screen.unmount();
}
