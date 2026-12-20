// The version number of ultragecko, kept in one place and copied everywhere it must appear.
//
//   node scripts/version.mts               print it; exit 1 if a copy disagrees
//   node scripts/version.mts 0.2.0         set it (pnpm bump 0.2.0)
//   node scripts/version.mts --tag v0.2.0  exit 1 unless the tag names the current version (CI)
//
// The source of truth is `[workspace.package] version` in Cargo.toml (every crate inherits it;
// the server prints it with --version). Copies: the "version" of every package.json in the
// workspace (the shell's becomes the desktop app's version: installer names, app.getVersion()
// and so the update check) and the workspace crates' entries in Cargo.lock. Setting a version
// rewrites all of them; the release workflow refuses a tag that does not match.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const CARGO = path.join(root, "Cargo.toml");
const PACKAGES = ["package.json", "shell/package.json", "web/app/package.json", "web/mic/package.json", "web/pitch/package.json", "web/game-wasm/package.json"];
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const WORKSPACE_VERSION = /(\[workspace\.package\][^[]*?\nversion\s*=\s*")([^"]+)(")/;
const PACKAGE_VERSION = /^(\s*"version":\s*")([^"]*)(")/m;

function cargoVersion(): string {
  const m = WORKSPACE_VERSION.exec(readFileSync(CARGO, "utf8"));
  if (!m) throw new Error("Cargo.toml: no version in [workspace.package]");
  return m[2];
}

function packageVersion(rel: string): string | null {
  return PACKAGE_VERSION.exec(readFileSync(path.join(root, rel), "utf8"))?.[2] ?? null;
}

/** Workspace crates in Cargo.lock whose version differs from `v`. */
function lockMismatches(v: string): string[] {
  const lock = readFileSync(path.join(root, "Cargo.lock"), "utf8");
  const out: string[] = [];
  for (const m of lock.matchAll(/\[\[package\]\]\nname = "(ultragecko-[^"]+)"\nversion = "([^"]+)"\n(?!source)/g)) {
    if (m[2] !== v) out.push(`Cargo.lock ${m[1]}: ${m[2]}`);
  }
  return out;
}

function check(): number {
  const v = cargoVersion();
  const bad = [
    ...PACKAGES.filter((p) => packageVersion(p) !== v).map((p) => `${p}: ${packageVersion(p) ?? "(none)"}`),
    ...lockMismatches(v),
  ];
  console.log(v);
  if (bad.length) {
    console.error(`These do not match Cargo.toml (${v}); run \`pnpm bump ${v}\`:\n  ${bad.join("\n  ")}`);
    return 1;
  }
  return 0;
}

function set(v: string): void {
  if (!SEMVER.test(v)) throw new Error(`not a version (MAJOR.MINOR.PATCH, optionally -pre): ${v}`);
  writeFileSync(CARGO, readFileSync(CARGO, "utf8").replace(WORKSPACE_VERSION, `$1${v}$3`));
  for (const rel of PACKAGES) {
    const file = path.join(root, rel);
    const text = readFileSync(file, "utf8");
    if (PACKAGE_VERSION.test(text)) writeFileSync(file, text.replace(PACKAGE_VERSION, `$1${v}$3`));
    // A package.json without one gets it after "private" (the root one is written so).
    else writeFileSync(file, text.replace(/^(\s*)("private": true,\n)/m, `$1$2$1"version": "${v}",\n`));
  }
  // Rewrites the workspace crates' versions in Cargo.lock (nothing else changes offline).
  execFileSync("cargo", ["update", "--workspace", "--offline"], { cwd: root, stdio: "inherit" });
  const after = check();
  if (after !== 0) throw new Error("the version was not set everywhere");
  console.log(`version set to ${v}; commit, then tag v${v} (docs/releasing.md)`);
}

const args = process.argv.slice(2);
if (args[0] === "--tag") {
  const tag = args[1] ?? "";
  const v = cargoVersion();
  if (tag.replace(/^refs\/tags\//, "") !== `v${v}`) {
    console.error(`tag ${tag} does not match the version in Cargo.toml (${v}): expected v${v}`);
    process.exit(1);
  }
  process.exit(check());
} else if (args[0]) {
  set(args[0]);
} else {
  process.exit(check());
}
