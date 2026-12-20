/**
 * Applies the look settings to the document: `fx-off` / `fx-subtle` / `fx-full` (CSS
 * animations are scoped by these classes).
 */
import { settings, type EffectsLevel } from "../settings";

export function installLook(): void {
  const root = document.documentElement;
  let last = "";
  const apply = () => {
    const fx = settings.value.effects;
    if (fx === last) return;
    last = fx;
    root.classList.remove("fx-off", "fx-subtle", "fx-full");
    root.classList.add(`fx-${fx}`);
  };
  apply();
  settings.subscribe(apply);
}

export function effects(): EffectsLevel {
  return settings.value.effects;
}
