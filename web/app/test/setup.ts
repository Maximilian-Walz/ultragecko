// Lets `node --test` load the app's TypeScript sources directly (Node strips the types):
// the sources import each other without extensions, as Vite allows, so relative
// specifiers without one are retried with ".ts". Pure modules only: nothing here provides
// a DOM (imported images are just their file name); tests that need `window` timers alias it to globalThis themselves.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) return next(`${specifier}.ts`, context);
      throw e;
    }
  },
  load(url, context, next) {
    if (!url.endsWith(".webp")) return next(url, context);
    return { format: "module", source: `export default ${JSON.stringify(url.slice(url.lastIndexOf("/") + 1))};`, shortCircuit: true };
  },
});
