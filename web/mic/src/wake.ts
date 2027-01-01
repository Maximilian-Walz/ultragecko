// The page is back after the phone slept, another app was open, or the network was away.
// Phones cut connections and the microphone meanwhile, often without telling the page, so
// whoever holds one looks after it then instead of waiting for a timeout.

const listeners = new Set<(awayMs: number) => void>();
let hiddenAt: number | null = document.visibilityState === "hidden" ? Date.now() : null;

function wake(): void {
  if (document.visibilityState !== "visible") return;
  // Date.now, here and in the watchdogs: performance.now stands still on some sleeping phones.
  const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
  hiddenAt = null;
  for (const fn of listeners) fn(away);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") hiddenAt = Date.now();
  else wake();
});
// Back from the browser's page cache (iOS), and the Wi-Fi is there again.
window.addEventListener("pageshow", (e) => e.persisted && wake());
window.addEventListener("online", wake);

/** `fn(awayMs)`: the page is visible or online again after being hidden this long (0: it was visible). */
export function onWake(fn: (awayMs: number) => void): void {
  listeners.add(fn);
}
