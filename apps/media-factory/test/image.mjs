// Run from any directory on a machine with Docker.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stageMediaImage } from "../../../scripts/ci/media-image-context.mjs";
import { ambience, answer, command } from "./fixture.mjs";

const image = "clockgrove-media-test";
const context = await mkdtemp(path.join(tmpdir(), "media-image-"));
try {
  await stageMediaImage(context);
  execFileSync("docker", ["build", "--platform=linux/amd64", "-t", image, context], {
    stdio: "inherit",
  });
} finally {
  await rm(context, { recursive: true, force: true });
}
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
