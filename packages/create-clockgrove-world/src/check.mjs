import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const world = await realpath(path.resolve(import.meta.dirname, ".."));
assert.equal(await realpath(process.cwd()), world, "Run the check from the world root");
const require = createRequire(import.meta.url);
const run = (entry, args) =>
  execFileSync(process.execPath, [require.resolve(entry), ...args], {
    cwd: world,
    stdio: "inherit",
  });
await rm(path.join(world, "artifact.json"), { force: true });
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
