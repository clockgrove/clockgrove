// Records every module the process resolves, written to RECORD_LOADS as it exits: a test reads
// which providers a desk loaded.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const loaded = new Set();
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    loaded.add(resolved.url);
    return resolved;
  },
});
process.on("exit", () => writeFileSync(process.env.RECORD_LOADS, JSON.stringify([...loaded])));
