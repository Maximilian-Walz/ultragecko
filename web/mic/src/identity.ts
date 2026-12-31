// Who this phone is: the random device id (kept in local storage, sent in the mic
// `hello` and with queue requests), the guest's name, shared by the Microphone, Songs and
// Queue tabs, and their gecko.
import { avatarFromName, parseAvatar } from "@ultragecko/pitch/gecko/avatar.ts";
import type { GeckoAvatar } from "@ultragecko/pitch/gecko/svg.ts";

const DEVICE_KEY = "ultragecko.deviceId";
const NAME_KEY = "ultragecko.name";
const GECKO_KEY = "ultragecko.gecko";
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
  // The first name gives the gecko; it then stays, whatever the name.
  if (!storedGecko()) setGuestGecko(guestGecko(n));
  localStorage.setItem(NAME_KEY, n);
  for (const fn of listeners) fn(n);
}

export function onNameChange(fn: (name: string) => void): void {
  listeners.add(fn);
}

const geckoListeners = new Set<(gecko: GeckoAvatar) => void>();

function storedGecko(): GeckoAvatar | null {
  try {
    return parseAvatar(JSON.parse(localStorage.getItem(GECKO_KEY) ?? "null"));
  } catch {
    return null;
  }
}

/** The guest's gecko: the one they have, else the one their name (`typed`, before there is any) gets. */
export function guestGecko(typed = ""): GeckoAvatar {
  return storedGecko() ?? avatarFromName(guestName() || typed);
}

export function setGuestGecko(gecko: GeckoAvatar): void {
  localStorage.setItem(GECKO_KEY, JSON.stringify(gecko));
  for (const fn of geckoListeners) fn(gecko);
}

export function onGeckoChange(fn: (gecko: GeckoAvatar) => void): void {
  geckoListeners.add(fn);
}
