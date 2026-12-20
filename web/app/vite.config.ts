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

// The built UI is served by the ultragecko server at `/` (its files under `/app/`, so they
// never collide with the mic pages' `/assets/`). In dev, Vite serves the UI with HMR and
// proxies the API and WebSockets to a running server (UG_SERVER_URL, default :8080; the
// Electron shell's dev mode starts both and sets it).
const server = process.env.UG_SERVER_URL ?? "http://127.0.0.1:8080";

export default defineConfig({
  base: "/",
  server: {
    port: Number(process.env.UG_VITE_PORT ?? 5173),
    strictPort: true,
    proxy: {
      "/api": { target: server, changeOrigin: false },
      "/ws": { target: server.replace(/^http/, "ws"), ws: true },
      "/qr.svg": { target: server },
    },
  },
  build: { target: "es2023", assetsDir: "app" },
  plugins: [fontLicenses("app/licenses")],
});
