// Builds the pitch detector wasm and copies it where the web code imports it.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
execFileSync(
  "cargo",
  ["build", "-p", "ultragecko-pitch-wasm", "--target", "wasm32-unknown-unknown", "--release"],
  { cwd: root, stdio: "inherit" },
);
const src = resolve(root, "target/wasm32-unknown-unknown/release/ultragecko_pitch_wasm.wasm");
const dest = resolve(import.meta.dirname, "../src/generated/pitch.wasm");
mkdirSync(resolve(dest, ".."), { recursive: true });
copyFileSync(src, dest);
console.log(`pitch.wasm: ${statSync(dest).size} bytes -> ${dest}`);
