#!/usr/bin/env node
// The clockgrove executable. Node runs the TypeScript sources directly: the hooks only teach the
// module loader the repository's `./x.js` -> `./x.ts` import convention and transform the TypeScript
// syntax Node's strip-only mode does not support. There is no build step.
import "../../simulator/cli/typescript-hooks.mjs";

const { main } = await import("../../simulator/cli/main.ts");
const args = process.argv.slice(2);
if (args[0] === "pack" && args[1] === "make") {
  const { COMMANDS } = await import("../../simulator/cli/commands/index.ts");
  const { makeCommand } = await import("./living-checks.ts");
  process.exitCode = await main(args, new Map(COMMANDS).set("pack make", makeCommand));
} else process.exitCode = await main(args);
