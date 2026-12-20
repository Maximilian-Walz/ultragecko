// Lets `node --test` load the app's TypeScript sources directly (Node strips the types):
// the sources import each other without extensions, as Vite allows, so relative
// specifiers without one are retried with ".ts". Pure modules only: nothing here provides
// a DOM; tests that need `window` timers alias it to globalThis themselves.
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
});
