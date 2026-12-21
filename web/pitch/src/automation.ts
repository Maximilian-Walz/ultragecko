// Test hooks (window.ugApp, ugMics, ugSettings, ugQueue, ugPitch, ugAudio on the game; ugGuest and
// ugMic on the phone page) exist only when the page was started for automation:
// `?automation=1` in its URL, or `globalThis.__ugAutomation = true` set before the page's
// scripts ran (the e2e harness does this with an init script). Normal runs have none, so
// internals do not become an API.

/** Whether this page runs under automation (e2e tests, perf and screenshot tools). */
export const automation: boolean =
  (globalThis as { __ugAutomation?: unknown }).__ugAutomation === true ||
  new URLSearchParams(globalThis.location?.search ?? "").get("automation") === "1";

/** Sets `window[name] = value`, only under automation. */
export function exposeForAutomation(name: string, value: unknown): void {
  if (automation) (globalThis as Record<string, unknown>)[name] = value;
}
