// Turbo includes passthrough arguments in its task hash. A repository run has
// already compiled these roots together. Standalone and test tasks still need them.
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (!args.includes("--checked-together")) {
  const result = spawnSync("tsc", ["--noEmit", "--project", "tsconfig.json", ...args], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
