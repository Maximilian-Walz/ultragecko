// Writes THIRD-PARTY-NOTICES.md: the third-party code and fonts that end up in what we ship.
//
//   node scripts/third-party-notices.mts            # the list (checked in)
//   node scripts/third-party-notices.mts --full     # plus every licence file, for binary releases
//
// - Rust crates compiled into the server binary and into the two WebAssembly modules
//   (crates/game-wasm, crates/pitch-wasm), from `cargo metadata`: normal dependencies only,
//   no build scripts' or proc macros' own dependencies (they run at build time and are not
//   shipped), for every target platform.
// - npm packages bundled into the web pages (web/app, web/mic): their runtime dependencies.
// - npm packages the desktop shell uses at run time (the updater), with their dependencies.
// - Electron, which a packaged desktop app ships (its own LICENSE and LICENSES.chromium.html
//   come with the Electron distribution).
//
// MIT, BSD and similar licences require their copyright notice and licence text in binary
// distributions: release packaging must run this with --full and ship the result.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const full = process.argv.includes("--full");
const out = path.join(root, full ? "target/THIRD-PARTY-NOTICES-full.md" : "THIRD-PARTY-NOTICES.md");

interface CargoPackage {
  id: string;
  name: string;
  version: string;
  license: string | null;
  license_file: string | null;
  repository: string | null;
  manifest_path: string;
  source: string | null;
  targets: { kind: string[] }[];
}
interface DepKind {
  kind: string | null;
}
interface ResolveNode {
  id: string;
  deps: { pkg: string; dep_kinds: DepKind[] }[];
}

const meta = JSON.parse(
  execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }),
) as { packages: CargoPackage[]; resolve: { nodes: ResolveNode[] }; workspace_members: string[] };
const byId = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
const isProcMacro = (p: CargoPackage) => p.targets.some((t) => t.kind.includes("proc-macro"));

// Walk the normal-dependency graph from the shipped workspace crates.
const shippedRoots = ["ultragecko-server", "ultragecko-game-wasm", "ultragecko-pitch-wasm"];
const seen = new Set<string>();
const stack = meta.packages.filter((p) => shippedRoots.includes(p.name) && meta.workspace_members.includes(p.id)).map((p) => p.id);
while (stack.length) {
  const id = stack.pop()!;
  if (seen.has(id)) continue;
  seen.add(id);
  for (const d of nodes.get(id)?.deps ?? []) {
    const normal = d.dep_kinds.some((k) => k.kind === null);
    const dep = byId.get(d.pkg);
    if (normal && dep && !isProcMacro(dep)) stack.push(d.pkg);
  }
}
const crates = [...seen]
  .map((id) => byId.get(id)!)
  .filter((p) => p.source !== null) // third-party only, not our workspace crates
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

function licenceFiles(dir: string, declared: string | null): string[] {
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice|unlicense)/i.test(f));
  if (declared) files.push(declared);
  return [...new Set(files)].map((f) => path.join(dir, f)).filter((f) => existsSync(f));
}

// npm packages bundled into the pages.
interface NpmEntry {
  name: string;
  version: string;
  license: string;
  url: string;
  dir: string;
}
const npm = new Map<string, NpmEntry>();
for (const pkgDir of ["web/app", "web/mic"]) {
  const pkg = JSON.parse(readFileSync(path.join(root, pkgDir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    if (name.startsWith("@ultragecko/")) continue;
    const dir = path.join(root, pkgDir, "node_modules", name);
    const p = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      version: string;
      license?: string;
      homepage?: string;
      repository?: string | { url: string };
    };
    const repo = typeof p.repository === "string" ? p.repository : p.repository?.url;
    npm.set(name, { name, version: p.version, license: p.license ?? "see package", url: p.homepage ?? repo ?? "", dir });
  }
}
// The desktop shell's runtime dependencies, which electron-builder packs into app.asar, with
// theirs (pnpm puts a package's dependencies next to it, in the same node_modules).
const shellNpm = new Map<string, NpmEntry>();
const addShell = (name: string, from: string): void => {
  const found = [path.join(from, "node_modules", name), path.join(from, "..", name), path.join(from, "..", "..", name)].find((d) => existsSync(path.join(d, "package.json")));
  if (!found) throw new Error(`${name}, needed by ${from}, is not installed`);
  const dir = realpathSync(found);
  if (shellNpm.has(dir)) return;
  const p = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
    version: string;
    license?: string;
    homepage?: string;
    repository?: string | { url: string };
    dependencies?: Record<string, string>;
  };
  const repo = typeof p.repository === "string" ? p.repository : p.repository?.url;
  shellNpm.set(dir, { name, version: p.version, license: p.license ?? "see package", url: p.homepage ?? repo ?? "", dir });
  for (const d of Object.keys(p.dependencies ?? {})) addShell(d, dir);
};
const shellDeps = (JSON.parse(readFileSync(path.join(root, "shell/package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies;
for (const name of Object.keys(shellDeps ?? {})) addShell(name, path.join(root, "shell"));
const shellPackages = [...shellNpm.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const electronPkg = JSON.parse(readFileSync(path.join(root, "shell/node_modules/electron/package.json"), "utf8")) as { version: string; license: string };

const lines: string[] = [
  "# Third-party notices",
  "",
  "<!-- Generated by `pnpm licenses` (scripts/third-party-notices.mts); do not edit. -->",
  "",
  "ultragecko is licensed under the GPL-3.0-or-later (see LICENSE). It includes the following",
  "third-party software and fonts, each under its own licence. Licence texts: the fonts' are",
  "shipped next to them (`licenses/` in the built web pages); the Rust crates' are in each",
  "crate's source (crates.io) and are collected by `node scripts/third-party-notices.mts --full`",
  "for binary releases.",
  "",
  "## Fonts and web packages (bundled into the game UI and the phone page)",
  "",
  "| Package | Version | Licence | Source |",
  "| --- | --- | --- | --- |",
  ...[...npm.values()].sort((a, b) => a.name.localeCompare(b.name)).map((p) => `| ${p.name} | ${p.version} | ${p.license} | ${p.url} |`),
  "",
  "## Desktop shell",
  "",
  "| Package | Version | Licence | Notes |",
  "| --- | --- | --- | --- |",
  `| electron | ${electronPkg.version} | ${electronPkg.license} | Ships Chromium and Node.js; their notices are in the Electron distribution (LICENSE, LICENSES.chromium.html). |`,
  ...shellPackages.map((p) => `| ${p.name} | ${p.version} | ${p.license} | ${p.url} |`),
  "",
  "## Rust crates (compiled into the server binary and the WebAssembly modules)",
  "",
  "| Crate | Version | Licence | Source |",
  "| --- | --- | --- | --- |",
  ...crates.map((c) => `| ${c.name} | ${c.version} | ${c.license ?? "see licence file"} | ${c.repository ?? ""} |`),
  "",
];

if (full) {
  lines.push("## Licence texts", "");
  const sections: [string, string[]][] = [
    ...[...npm.values(), ...shellPackages].map((p): [string, string[]] => [`${p.name} ${p.version}`, licenceFiles(p.dir, null)]),
    ...crates.map((c): [string, string[]] => [`${c.name} ${c.version}`, licenceFiles(path.dirname(c.manifest_path), c.license_file)]),
  ];
  for (const [title, files] of sections) {
    lines.push(`### ${title}`, "");
    if (files.length === 0) lines.push("(No licence file in the package; see its declared licence above.)", "");
    for (const f of files) lines.push(`#### ${path.basename(f)}`, "", "```text", readFileSync(f, "utf8").trimEnd(), "```", "");
  }
}

writeFileSync(out, lines.join("\n"));
console.log(`${path.relative(root, out)}: ${crates.length} crates, ${npm.size + shellNpm.size} npm packages`);
