import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const run = (entry, args) =>
  execFileSync(process.execPath, [require.resolve(entry), ...args], { stdio: "inherit" });
run("@clockgrove/world-toolchain/clockgrove", [
  "world",
  "check",
  "--brief",
  "world-brief.yaml",
  "--pack",
  "pack",
  "--out",
  "artifact.json",
]);
run("@clockgrove/world-toolchain/web", [
  "--pack",
  "pack",
  "--artifact",
  "artifact.json",
  "--out",
  "web",
  "--test",
]);
await import("./replay-world.mjs");
