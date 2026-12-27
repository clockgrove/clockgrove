#!/usr/bin/env node
// The clockgrove executable. Node runs the TypeScript sources directly: the hooks only teach the
// module loader the repository's `./x.js` -> `./x.ts` import convention and transform the TypeScript
// syntax Node's strip-only mode does not support. There is no build step.
import "./typescript-hooks.mjs";

// Text authoring needs the toolchain's living command runner.
if (process.argv[2] === "pack" && process.argv[3] === "from-text") {
  await import("../../world-toolchain/src/clockgrove.mjs");
} else {
  const { main } = await import("./main.ts");
  process.exitCode = await main(process.argv.slice(2));
}
