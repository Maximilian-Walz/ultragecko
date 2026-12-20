import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** The bundled fonts' licence texts (SIL OFL 1.1 asks for them to ship with the fonts). */
function fontLicenses(dir: string): Plugin {
  const fonts = ["@fontsource/tilt-neon", "@fontsource-variable/atkinson-hyperlegible-next"];
  return {
    name: "font-licenses",
    apply: "build",
    generateBundle() {
      for (const f of fonts) {
        this.emitFile({
          type: "asset",
          fileName: `${dir}/${f.split("/")[1]}-OFL.txt`,
          source: readFileSync(resolve(import.meta.dirname, "node_modules", f, "LICENSE"), "utf8"),
        });
      }
    },
  };
}

// Two pages, both served by the Rust server from the build output:
// mic.html at /mic (phones, HTTPS) and host.html at /debug/mics (mic debug page, loopback
// HTTP; `/` there is the game UI from web/app).
export default defineConfig({
  base: "/",
  plugins: [fontLicenses("assets/licenses")],
  build: {
    target: "es2020", // older phones; Safari 14.1 is the AudioWorklet floor anyway
    rollupOptions: {
      input: {
        mic: resolve(import.meta.dirname, "mic.html"),
        host: resolve(import.meta.dirname, "host.html"),
      },
    },
  },
});
