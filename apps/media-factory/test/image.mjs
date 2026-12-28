// Run from any directory on a machine with Docker.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ambience, command } from "./fixture.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const image = "clockgrove-media-test";
execFileSync("docker", ["build", "-f", "apps/media-factory/Dockerfile", "-t", image, "."], {
  cwd: root,
  stdio: "inherit",
});
const options = { input: JSON.stringify(ambience) + "\n" };
const host = execFileSync(command, ["sound"], options);
assert.equal(JSON.parse(host.subarray(0, host.indexOf(10))).silent, false);
const inside = execFileSync(
  "docker",
  ["run", "--rm", "-i", "--network=none", "--read-only", image, "sound"],
  options,
);
assert.deepEqual(inside, host);
console.log("Identical ambience and transcript");
