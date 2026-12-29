// Replace only the paid boundaries. No production flag selects a recording.
import { registerHooks } from "node:module";

registerHooks({
  resolve(name, ctx, next) {
    if (
      (ctx.parentURL?.endsWith("/src/jobs.ts") && name === "./adapters/assetgrove.js") ||
      (ctx.parentURL?.endsWith("/src/check.ts") &&
        [
          "./checks.js",
          "./adapters/anthropic.js",
          "./adapters/transcription.js",
          "./adapters/rekognition.js",
        ].includes(name))
    )
      return { url: new URL("recordings.mjs", import.meta.url).href, shortCircuit: true };
    return next(name, ctx);
  },
});
