// Builds crates/game-wasm for wasm32 and generates the ES module, .wasm and
// .d.ts in ../pkg with wasm-bindgen (`--target web`).
//
// Needs the wasm32 target and a wasm-bindgen-cli whose version equals the
// `wasm-bindgen` crate version pinned in the root Cargo.toml:
//   rustup target add wasm32-unknown-unknown
//   cargo install wasm-bindgen-cli --version 0.2.130 --locked
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";

const debug = process.argv.includes("--debug");
const root = resolve(import.meta.dirname, "../../..");
const out = resolve(import.meta.dirname, "../pkg");

const pinned = /^wasm-bindgen = "=([^"]+)"/m.exec(readFileSync(resolve(root, "Cargo.toml"), "utf8"))?.[1];
let cli = "";
try {
  cli = execFileSync("wasm-bindgen", ["--version"], { encoding: "utf8" }).trim().split(" ")[1] ?? "";
} catch {
  console.error(`wasm-bindgen not found; run: cargo install wasm-bindgen-cli --version ${pinned} --locked`);
  process.exit(1);
}
if (pinned && cli !== pinned) {
  console.error(`wasm-bindgen-cli ${cli} does not match the crate (${pinned}); run: cargo install wasm-bindgen-cli --version ${pinned} --locked`);
  process.exit(1);
}

const profile = debug ? [] : ["--release"];
execFileSync(
  "cargo",
  ["build", "-p", "ultragecko-game-wasm", "--target", "wasm32-unknown-unknown", ...profile],
  { cwd: root, stdio: "inherit" },
);
const wasm = resolve(
  root,
  `target/wasm32-unknown-unknown/${debug ? "debug" : "release"}/ultragecko_game_wasm.wasm`,
);
rmSync(out, { recursive: true, force: true });
execFileSync(
  "wasm-bindgen",
  ["--target", "web", "--out-dir", out, "--out-name", "game", ...(debug ? ["--debug", "--keep-debug"] : []), wasm],
  { stdio: "inherit" },
);
console.log(`game_bg.wasm: ${statSync(resolve(out, "game_bg.wasm")).size} bytes -> ${out}`);
