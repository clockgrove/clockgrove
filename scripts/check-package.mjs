// Turbo includes passthrough arguments in its task hash. A repository run has
// already compiled these roots together. Standalone and test tasks still need them.
import { spawnSync } from "node:child_process";

if (process.argv[2] !== "--checked-together") {
  const result = spawnSync("tsc", ["--noEmit", "--project", "tsconfig.json"], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
