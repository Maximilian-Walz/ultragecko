// Packages the desktop app with electron-builder (shell/electron-builder.yml) from parts that are
// already built; `pnpm dist` builds them first and then runs this.
//
//   node scripts/package-app.mts [electron-builder options, e.g. --linux AppImage]
//
// Needs: target/dist/ultragecko[.exe] (`cargo build --profile dist -p ultragecko-server`, after
// the web builds: it embeds them), target/THIRD-PARTY-NOTICES-full.md
// (`node scripts/third-party-notices.mts --full`) and the compiled shell (`pnpm --dir shell build`).
// Stages the Linux icon set as shell/build-resources/icons/<size>x<size>.png (the names
// electron-builder wants) from shell/assets/icon-<size>.png (scripts/build-icon.mts).
// Output: shell/release/. Never publishes anything.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const shellDir = path.join(root, "shell");
const exe = process.platform === "win32" ? "ultragecko.exe" : "ultragecko";

const need: [string, string][] = [
  [path.join(root, "target", "dist", exe), "cargo build --profile dist -p ultragecko-server (after pnpm build of web/app and web/mic)"],
  [path.join(root, "target", "THIRD-PARTY-NOTICES-full.md"), "node scripts/third-party-notices.mts --full"],
  [path.join(shellDir, "dist", "main.js"), "pnpm --dir shell build"],
  [path.join(root, "web", "app", "dist", "index.html"), "pnpm --dir web/app build"],
  [path.join(root, "web", "mic", "dist", "mic.html"), "pnpm --dir web/mic build"],
];
const missing = need.filter(([f]) => !existsSync(f));
if (missing.length) {
  console.error(`missing build output (pnpm dist builds everything):\n${missing.map(([f, how]) => `  ${path.relative(root, f)}: ${how}`).join("\n")}`);
  process.exit(1);
}
// The server embeds the web builds at compile time: a binary older than them would ship a stale UI.
const bin = statSync(need[0][0]).mtimeMs;
for (const web of ["web/app/dist/index.html", "web/mic/dist/mic.html"]) {
  if (statSync(path.join(root, web)).mtimeMs > bin) {
    console.error(`${web} is newer than target/dist/${exe}: rebuild the server (cargo build --profile dist -p ultragecko-server)`);
    process.exit(1);
  }
}

const icons = path.join(shellDir, "build-resources", "icons");
rmSync(icons, { recursive: true, force: true });
mkdirSync(icons, { recursive: true });
for (const f of readdirSync(path.join(shellDir, "assets"))) {
  const m = /^icon-(\d+)\.png$/.exec(f);
  if (m) copyFileSync(path.join(shellDir, "assets", f), path.join(icons, `${m[1]}x${m[1]}.png`));
}

const cli = path.join(shellDir, "node_modules", "electron-builder", "cli.js");
const r = spawnSync(process.execPath, [cli, "--config", "electron-builder.yml", "--publish", "never", ...process.argv.slice(2)], {
  cwd: shellDir,
  stdio: "inherit",
});
process.exit(r.status ?? 1);
