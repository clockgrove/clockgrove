// Run from any directory on a machine with Docker.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ambience, answer, command } from "./fixture.mjs";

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

// How long one job takes in a container that is already running, as a world's own container runs it.
const container = execFileSync(
  "docker",
  ["run", "--rm", "-d", "--network=none", "--read-only", "--entrypoint=sleep", image, "600"],
  { encoding: "utf8" },
).trim();
try {
  const timed = (body) => {
    const start = performance.now();
    const run = spawnSync("docker", ["exec", "-i", container, ...entrypoint, "draw"], {
      input: JSON.stringify(body) + "\n",
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ...run, ms: Math.round(performance.now() - start) };
  };
  const entrypoint = JSON.parse(
    execFileSync("docker", ["inspect", "--format={{json .Config.Entrypoint}}", image], {
      encoding: "utf8",
    }),
  );
  const starts = [1, 2, 3].map(() => timed({}).ms);
  const draws = [1, 2, 3].map(() => {
    const run = timed({ answer, format: "png" });
    assert.equal(run.status, 0, String(run.stderr));
    const png = run.stdout.subarray(run.stdout.indexOf(10) + 1);
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    return run.ms;
  });
  console.log(
    `In the image: starting ${starts.join(", ")} ms; one picture, start included, ${draws.join(", ")} ms`,
  );
} finally {
  execFileSync("docker", ["rm", "-f", container]);
}
