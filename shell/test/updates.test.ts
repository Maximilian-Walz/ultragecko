import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ownAppImage, replaceFile, startAfterExit } from "../src/appimage.ts";
import { Updates, type Installer, type UpdateState } from "../src/updates.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

/** An Updates with a hand-driven installer; `downloads` holds every download ever started. */
function setup(latest: string | null = "1.1.0", withInstaller = true) {
  const downloads: { signal: AbortSignal; percent(p: number): void; done(): void; fail(): void }[] = [];
  const installs: boolean[] = [];
  const states: (UpdateState | null)[] = [];
  let checks = 0;
  const installer: Installer = {
    download: (_v, signal, percent) =>
      new Promise((done, reject) => {
        signal.addEventListener("abort", () => reject(new Error("stopped")));
        downloads.push({ signal, percent, done, fail: () => reject(new Error("no such file")) });
      }),
    install: async (restart) => void installs.push(restart),
  };
  const updates = new Updates({
    check: async () => (checks++, latest ? { current: "1.0.0", latest } : null),
    installer: withInstaller ? installer : null,
    onChange: (s) => states.push(s),
  });
  return { updates, downloads, installs, states, checks: () => checks };
}

test("automatic: downloads, reports progress, installs when the game quits", async () => {
  const t = setup();
  await t.updates.setMode("auto");
  assert.deepEqual(t.updates.state, { state: "downloading", latest: "1.1.0", percent: 0 });
  t.downloads[0].percent(41.7);
  assert.deepEqual(t.states.at(-1), { state: "downloading", latest: "1.1.0", percent: 41 });
  await t.updates.installOnQuit(false);
  assert.deepEqual(t.installs, [], "half a download is never installed");
  t.downloads[0].done();
  await tick();
  assert.deepEqual(t.states.at(-1), { state: "ready", latest: "1.1.0" });
  await t.updates.installOnQuit(true);
  assert.deepEqual(t.installs, [true]);
});

test("nothing is downloaded while somebody sings; it starts again afterwards", async () => {
  const t = setup();
  t.updates.setSinging(true);
  await t.updates.setMode("auto");
  assert.equal(t.downloads.length, 0);
  t.updates.setSinging(false);
  assert.equal(t.downloads.length, 1);
  t.updates.setSinging(true);
  assert.ok(t.downloads[0].signal.aborted);
  await tick();
  assert.equal(t.downloads.length, 1);
  t.updates.setSinging(false);
  assert.equal(t.downloads.length, 2);
  // A song left at once: the old download has not ended yet when the new one is wanted.
  t.updates.setSinging(true);
  t.updates.setSinging(false);
  await tick();
  assert.equal(t.downloads.length, 3);
  assert.ok(!t.downloads[2].signal.aborted);
});

test("only tell me: a note, no download; switching after the download installs nothing", async () => {
  const t = setup();
  await t.updates.setMode("notify");
  assert.deepEqual(t.updates.state, { state: "available", latest: "1.1.0" });
  assert.equal(t.downloads.length, 0);
  await t.updates.setMode("auto");
  t.downloads[0].done();
  await tick();
  assert.ok(t.updates.installsOnQuit);
  for (const mode of ["notify", "off"] as const) {
    await t.updates.setMode(mode);
    await t.updates.installOnQuit(false);
  }
  assert.deepEqual(t.installs, []);
  assert.equal(t.checks(), 1, "asked once per run");
});

test("off: nothing is asked", async () => {
  const t = setup();
  await t.updates.setMode("off");
  assert.equal(t.checks(), 0);
  assert.equal(t.updates.state, null);
});

test("a failed download, or a package that cannot update itself: the note with the link", async () => {
  const t = setup();
  await t.updates.setMode("auto");
  t.downloads[0].fail();
  await tick();
  assert.deepEqual(t.states.at(-1), { state: "available", latest: "1.1.0" });
  t.updates.setSinging(true);
  t.updates.setSinging(false);
  assert.equal(t.downloads.length, 1, "not tried again in this run");
  const deb = setup("1.1.0", false);
  await deb.updates.setMode("auto");
  assert.deepEqual(deb.updates.state, { state: "available", latest: "1.1.0" });
  const none = setup(null);
  await none.updates.setMode("auto");
  assert.equal(none.updates.state, null);
  assert.equal(none.downloads.length, 0);
});

test("only the AppImage this game runs from is its own", () => {
  const env = { APPIMAGE: "/home/a/ug.AppImage", APPDIR: "/tmp/.mount_ug" };
  assert.equal(ownAppImage(env, "/tmp/.mount_ug/resources"), "/home/a/ug.AppImage");
  assert.equal(ownAppImage(env, "/opt/ultragecko/resources"), null, "started from another AppImage");
  assert.equal(ownAppImage(env, "/tmp/.mount_ugly/resources"), null);
  assert.equal(ownAppImage({}, "/opt/ultragecko/resources"), null);
});

test("replaceFile: the new file is in place and executable; a failure keeps the old one", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ug-replace-"));
  const game = path.join(dir, "game");
  const update = path.join(dir, "update");
  writeFileSync(game, "old");
  await assert.rejects(replaceFile(update, game));
  assert.equal(readFileSync(game, "utf8"), "old");
  writeFileSync(update, "new", { mode: 0o600 });
  await replaceFile(update, game);
  assert.equal(readFileSync(game, "utf8"), "new");
  // Windows has no such permission (and no AppImage).
  if (process.platform !== "win32") assert.equal(statSync(game).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(dir), ["game"], "nothing left behind");
});

test("startAfterExit: waits for the old process, keeps the arguments as they are", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ug restart "));
  const game = path.join(dir, "my game");
  writeFileSync(game, '#!/bin/sh\nprintf "%s|" "$@" > out.tmp && mv out.tmp out\n', { mode: 0o755 });
  const old = spawn("sleep", ["30"]);
  startAfterExit(game, ["--data-dir", "/a b/$HOME", "it's"], old.pid);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!existsSync(path.join(dir, "out")), "not while the old one runs");
  old.kill();
  for (let n = 0; n < 50 && !existsSync(path.join(dir, "out")); n++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(readFileSync(path.join(dir, "out"), "utf8"), "--data-dir|/a b/$HOME|it's|");
});
