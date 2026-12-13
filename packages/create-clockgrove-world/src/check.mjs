import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const run = (entry, args) =>
  execFileSync(process.execPath, [require.resolve(entry), ...args], { stdio: "inherit" });
await rm("artifact.json", { force: true });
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
