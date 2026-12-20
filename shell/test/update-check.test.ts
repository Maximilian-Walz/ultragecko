// Update check (src/update-check.ts): version precedence, picking the newest release, the
// daily cache, and "offline or any error → no update shown".
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  CHECK_INTERVAL_MS,
  checkForUpdate,
  compareVersions,
  isNewer,
  newestRelease,
  parseVersion,
  RELEASES_API,
  RELEASES_PAGE,
  USER_AGENT,
} from "../src/update-check.ts";

const dir = mkdtempSync(path.join(tmpdir(), "ug-update-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const cacheFile = () => path.join(dir, `cache-${++n}`, "update-check.json");

const cmp = (a: string, b: string) => Math.sign(compareVersions(parseVersion(a)!, parseVersion(b)!));

test("parseVersion: plain, v-prefixed, pre-release, build metadata; rejects the rest", () => {
  assert.deepEqual(parseVersion("0.1.0"), { core: [0, 1, 0], pre: [] });
  assert.deepEqual(parseVersion("v1.20.3"), { core: [1, 20, 3], pre: [] });
  assert.deepEqual(parseVersion("1.0.0-rc.1"), { core: [1, 0, 0], pre: ["rc", 1] });
  assert.deepEqual(parseVersion("1.0.0+linux.5"), { core: [1, 0, 0], pre: [] });
  for (const bad of ["", "1", "1.2", "1.2.3.4", "01.2.3", "v", "latest", "1.2.x", "1.2.3-", "nightly-2026"]) {
    assert.equal(parseVersion(bad), null, bad);
  }
});

test("compareVersions: semantic-versioning precedence", () => {
  // Numeric, not textual.
  assert.equal(cmp("0.10.0", "0.9.0"), 1);
  assert.equal(cmp("0.2.0", "0.10.0"), -1);
  assert.equal(cmp("1.0.0", "0.99.99"), 1);
  assert.equal(cmp("0.1.1", "0.1.0"), 1);
  assert.equal(cmp("0.1.0", "v0.1.0"), 0);
  assert.equal(cmp("1.0.0+a", "1.0.0+b"), 0);
  // The order example of semver.org §11.
  const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  for (let i = 0; i + 1 < order.length; i++) {
    assert.equal(cmp(order[i], order[i + 1]), -1, `${order[i]} < ${order[i + 1]}`);
    assert.equal(cmp(order[i + 1], order[i]), 1, `${order[i + 1]} > ${order[i]}`);
  }
});

test("isNewer: only a strictly newer, parseable version", () => {
  assert.equal(isNewer("0.2.0", "0.1.0"), true);
  assert.equal(isNewer("0.1.0", "0.1.0"), false);
  assert.equal(isNewer("0.1.0", "0.2.0"), false);
  assert.equal(isNewer("0.2.0-rc.1", "0.1.0"), true);
  assert.equal(isNewer("0.2.0-rc.1", "0.2.0"), false);
  assert.equal(isNewer("garbage", "0.1.0"), false);
  assert.equal(isNewer("0.2.0", "garbage"), false);
});

test("newestRelease: highest version, pre-releases included, drafts and odd tags skipped", () => {
  assert.equal(
    newestRelease([
      { tag_name: "v0.2.0", draft: false, prerelease: true },
      { tag_name: "v0.10.0", draft: true, prerelease: true },
      { tag_name: "v0.3.0-rc.1", draft: false, prerelease: true },
      { tag_name: "nightly", draft: false },
      { tag_name: 5 },
      null,
      "v9.9.9",
      { tag_name: "v0.3.0-beta.2", draft: false },
    ]),
    "0.3.0-rc.1",
  );
  assert.equal(newestRelease([]), null);
  assert.equal(newestRelease({ message: "API rate limit exceeded" }), null);
  assert.equal(newestRelease(null), null);
});

test("the request: fixed URLs, generic User-Agent, nothing else about the user", async () => {
  assert.match(RELEASES_PAGE, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases$/);
  assert.match(RELEASES_API, /^https:\/\/api\.github\.com\/repos\/[\w.-]+\/[\w.-]+\/releases\?per_page=\d+$/);
  const seen: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return Response.json([{ tag_name: "v0.2.0" }]);
  }) as typeof fetch;
  assert.deepEqual(await checkForUpdate({ current: "0.1.0", fetch: fetchFn }), { current: "0.1.0", latest: "0.2.0" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, RELEASES_API);
  assert.equal(seen[0].init?.method, undefined); // GET
  assert.equal(seen[0].init?.body, undefined);
  assert.deepEqual(seen[0].init?.headers, { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT });
  assert.doesNotMatch(USER_AGENT, /\d/); // no version or other identifier
});

test("offline or any error: no update, never a throw", async () => {
  const failing: [string, typeof fetch][] = [
    ["network error", (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch],
    ["HTTP 403 (rate limit)", (async () => new Response('{"message":"rate limit"}', { status: 403 })) as typeof fetch],
    ["HTTP 500", (async () => new Response("oops", { status: 500 })) as typeof fetch],
    ["not JSON", (async () => new Response("<html>")) as typeof fetch],
    ["unexpected JSON", (async () => Response.json({ releases: ["v9.0.0"] })) as typeof fetch],
    ["broken body", (async () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("reset")) }))) as typeof fetch],
    ["timeout", ((_u: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch],
  ];
  for (const [what, fetchFn] of failing) {
    assert.equal(await checkForUpdate({ current: "0.1.0", cacheFile: cacheFile(), fetch: fetchFn, timeoutMs: 50 }), null, what);
  }
  // An unusable cache location is no error either.
  const blocker = path.join(dir, "a-file");
  writeFileSync(blocker, "");
  const ok = (async () => Response.json([{ tag_name: "v0.2.0" }])) as typeof fetch;
  assert.deepEqual(await checkForUpdate({ current: "0.1.0", cacheFile: path.join(blocker, "x", "update-check.json"), fetch: ok }), {
    current: "0.1.0",
    latest: "0.2.0",
  });
});

test("cache: at most one request a day; a failed request keeps the last answer", async () => {
  const file = cacheFile();
  let calls = 0;
  let answer: () => Response = () => Response.json([{ tag_name: "v0.2.0" }]);
  const fetchFn = (async () => {
    calls++;
    return answer();
  }) as typeof fetch;
  let now = 1_000_000_000_000;
  const check = (current = "0.1.0") => checkForUpdate({ current, cacheFile: file, fetch: fetchFn, now: () => now });

  assert.deepEqual(await check(), { current: "0.1.0", latest: "0.2.0" });
  assert.equal(calls, 1);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { checkedAt: now, latest: "0.2.0" });
  // Within a day: from the cache, also after an update of the game itself.
  now += CHECK_INTERVAL_MS - 1;
  assert.deepEqual(await check(), { current: "0.1.0", latest: "0.2.0" });
  assert.equal(await check("0.2.0"), null);
  assert.equal(calls, 1);
  // A day later the request fails: the known answer stays, and the attempt counts.
  now += 1;
  answer = () => new Response("", { status: 502 });
  assert.deepEqual(await check(), { current: "0.1.0", latest: "0.2.0" });
  assert.equal(calls, 2);
  assert.deepEqual(await check(), { current: "0.1.0", latest: "0.2.0" });
  assert.equal(calls, 2);
  // A cache from the future (the clock was turned back) is stale.
  now -= 10 * CHECK_INTERVAL_MS;
  answer = () => Response.json([{ tag_name: "v0.3.0" }]);
  assert.deepEqual(await check(), { current: "0.1.0", latest: "0.3.0" });
  assert.equal(calls, 3);
  // A corrupt cache file is ignored.
  writeFileSync(file, "{not json");
  now += 1;
  assert.deepEqual(await check(), { current: "0.1.0", latest: "0.3.0" });
  assert.equal(calls, 4);
});
