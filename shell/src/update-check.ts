/**
 * Update check: is there a newer ultragecko release on GitHub than the one running?
 *
 * One plain, unauthenticated GET of the repository's public releases list
 * (`api.github.com/repos/<repo>/releases`) with a generic User-Agent and no identifiers
 * (no version, no machine or user id, no cookies). At most one request a day: the answer is
 * cached in the Electron profile directory (`update-check.json`). Every failure (offline,
 * timeout, rate limit, unexpected JSON, unreadable cache) ends in "no update known", never
 * in an error. Nothing is downloaded or installed: the game only shows a note with a way to
 * open the releases page.
 *
 * The game asks for the check only while Settings → Check for updates is On; main.ts decides
 * whether this build checks at all (packaged apps; tests through the hooks below).
 *
 * This module has no Electron imports, so its logic is unit-tested with plain Node
 * (shell/test/update-check.test.ts).
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** The repository releases are published in (`git remote get-url origin`). */
export const REPO = "Maximilian-Walz/ultragecko";
/** Opened in the system browser by "Update available"; a fixed URL, never one from the API. */
export const RELEASES_PAGE = `https://github.com/${REPO}/releases`;
/** All releases, pre-releases included (`/releases/latest` skips pre-releases, and ours are). */
export const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=10`;
/** Generic on purpose: GitHub requires a User-Agent, and this one says nothing about the user. */
export const USER_AGENT = "ultragecko-update-check";
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10_000;
/** Larger answers are not a releases list we understand. */
const MAX_BODY_BYTES = 4 << 20;

export interface UpdateInfo {
  /** The running version. */
  current: string;
  /** The newest release, newer than `current`. */
  latest: string;
}

interface Version {
  core: [number, number, number];
  /** Pre-release identifiers (`1.0.0-rc.1` → ["rc", 1]); empty for a release. */
  pre: (string | number)[];
}

/** Parses `1.2.3`, `v1.2.3`, `1.2.3-rc.1`, `1.2.3+build` (build metadata is ignored); null otherwise. */
export function parseVersion(text: string): Version | null {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!m) return null;
  const pre = m[4] ? m[4].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

/** Semantic-versioning precedence: < 0 if a is older than b, 0 if equal, > 0 if newer. */
export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  // A pre-release is older than its release.
  if (!a.pre.length || !b.pre.length) return (a.pre.length ? -1 : 0) + (b.pre.length ? 1 : 0);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    // Numeric identifiers are older than alphanumeric ones.
    if (typeof x === "number" && typeof y === "number") return x - y;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

/** True if version text `latest` is newer than `current` (false if either does not parse). */
export function isNewer(latest: string, current: string): boolean {
  const l = parseVersion(latest);
  const c = parseVersion(current);
  return !!l && !!c && compareVersions(l, c) > 0;
}

/** The newest published release in a GitHub releases list (drafts skipped), as `1.2.3`; null if none. */
export function newestRelease(json: unknown): string | null {
  if (!Array.isArray(json)) return null;
  let best: { text: string; v: Version } | null = null;
  for (const r of json) {
    if (!r || typeof r !== "object") continue;
    const { tag_name: tag, draft } = r as { tag_name?: unknown; draft?: unknown };
    if (draft === true || typeof tag !== "string") continue;
    const v = parseVersion(tag);
    if (v && (!best || compareVersions(v, best.v) > 0)) best = { text: tag.trim().replace(/^v/, ""), v };
  }
  return best?.text ?? null;
}

interface Cache {
  /** Unix ms of the last request (successful or not). */
  checkedAt: number;
  /** Newest release found by the last successful request (kept when a later one fails). */
  latest: string | null;
}

async function readCache(file: string): Promise<Cache | null> {
  try {
    const c = JSON.parse(await readFile(file, "utf8")) as Partial<Cache>;
    if (typeof c.checkedAt !== "number" || !Number.isFinite(c.checkedAt)) return null;
    return { checkedAt: c.checkedAt, latest: typeof c.latest === "string" && parseVersion(c.latest) ? c.latest : null };
  } catch {
    return null;
  }
}

async function writeCache(file: string, c: Cache): Promise<void> {
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(tmp, JSON.stringify(c));
    await rename(tmp, file);
  } catch {
    // Not cached: the next start asks again. Harmless.
  }
}

/** GETs the releases list; the newest release, or null on any failure. */
export async function fetchNewest(url: string, fetchFn: typeof fetch = fetch, timeoutMs = TIMEOUT_MS): Promise<string | null> {
  try {
    const res = await fetchFn(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT },
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.text();
    if (body.length > MAX_BODY_BYTES) return null;
    return newestRelease(JSON.parse(body));
  } catch {
    return null;
  }
}

export interface CheckOptions {
  /** The running version (app.getVersion()). */
  current: string;
  /** Where the last answer is kept; without one every call asks. */
  cacheFile?: string;
  apiUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * The newer release, or null (none, or not known: offline, error, rate limit). Never throws.
 * Asks GitHub only if the cached answer is older than a day.
 */
export async function checkForUpdate(opts: CheckOptions): Promise<UpdateInfo | null> {
  try {
    const now = (opts.now ?? Date.now)();
    const cached = opts.cacheFile ? await readCache(opts.cacheFile) : null;
    let latest = cached?.latest ?? null;
    // A cache from the future (clock changed) counts as stale.
    const fresh = cached !== null && cached.checkedAt <= now && now - cached.checkedAt < CHECK_INTERVAL_MS;
    if (!fresh) {
      const found = await fetchNewest(opts.apiUrl ?? RELEASES_API, opts.fetch, opts.timeoutMs);
      if (found) latest = found;
      if (opts.cacheFile) await writeCache(opts.cacheFile, { checkedAt: now, latest });
    }
    return latest && isNewer(latest, opts.current) ? { current: opts.current, latest } : null;
  } catch {
    return null;
  }
}
