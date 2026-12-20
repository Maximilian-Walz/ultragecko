// Who this phone is: the random device id (kept in local storage, sent in the mic
// `hello` and with queue requests) and the guest's name, shared by the Microphone,
// Songs and Queue tabs.

const DEVICE_KEY = "ultragecko.deviceId";
const NAME_KEY = "ultragecko.name";
export const NAME_MAX = 24;

/** Random id kept on this phone, so the game recognises it after reconnects and restarts. */
export function deviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    const rnd = crypto.getRandomValues(new Uint8Array(12));
    id = Array.from(rnd, (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

const listeners = new Set<(name: string) => void>();

/** The guest's name, "" until they entered one. */
export function guestName(): string {
  return (localStorage.getItem(NAME_KEY) ?? "").trim();
}

export function setGuestName(name: string): void {
  const n = name.trim().slice(0, NAME_MAX);
  if (!n || n === guestName()) return;
  localStorage.setItem(NAME_KEY, n);
  for (const fn of listeners) fn(n);
}

export function onNameChange(fn: (name: string) => void): void {
  listeners.add(fn);
}
