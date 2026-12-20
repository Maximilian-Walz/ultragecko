/**
 * A problem the player should see whatever screen is showing (e.g. the settings could not
 * be loaded or saved): a banner at the top with an optional action, e.g. "Retry".
 */
import { h } from "./dom";

let el: HTMLElement | null = null;

/** Shows (replaces) the banner; `null` hides it. */
export function showNotice(n: { message: string; action?: { label: string; run(): void } } | null): void {
  el?.remove();
  el = null;
  if (!n) return;
  el = h(
    "div",
    { class: "app-notice", role: "alert" },
    h("span", "app-notice-text", n.message),
    n.action
      ? h(
          "button",
          {
            class: "app-notice-action",
            tabindex: -1,
            onclick: (e: Event) => {
              e.stopPropagation();
              n.action!.run();
            },
          },
          n.action.label,
        )
      : null,
  );
  document.body.append(el);
}
