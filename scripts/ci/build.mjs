import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { root, subprocessEvidence } from "./evidence.mjs";

const directory = process.argv[2];
if (!directory || !path.isAbsolute(directory)) throw new Error("explicit build directory required");
await mkdir(directory, { recursive: true });
assert.deepEqual(await readdir(directory), [], "refuse overwriting prior build artifacts");
const worker = path.join(root, "apps/runtime/.wrangler/clockgrove-release-build");
await mkdir(path.dirname(worker), { recursive: true });
// Fixed source-relative producer destination makes esbuild's sources deterministic too.
// Refuse collisions rather than deleting an existing resource.
await mkdir(worker);
try {
  const date = execFileSync("git", ["show", "-s", "--format=%cI", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  for (const [config, artifact] of [
    ["ci", "worker"],
    ["mcp-fixture", "mcp-fixture"],
  ]) {
    const output = path.join(worker, artifact);
    const result = spawnSync(
      path.join(root, "node_modules/.bin/wrangler"),
      ["deploy", "--config", `infra/wrangler/${config}.json`, "--dry-run", "--outdir", output],
      {
        cwd: root,
        stdio: "inherit",
        env: {
          ...process.env,
          WRANGLER_SEND_METRICS: "false",
          CLOCKGROVE_BUILD_DATE: new Date(date).toISOString(),
          NODE_OPTIONS: `--import=${path.join(root, "scripts/ci/build-metadata.mjs")}`,
        },
      },
    );
    const observed = subprocessEvidence(result);
    if (observed.status !== "passed")
      throw new Error(
        `candidate ${artifact} bundle failed: ${JSON.stringify(observed)}; usage unknown`,
      );
    await cp(output, path.join(directory, artifact), { recursive: true });
  }
} finally {
  await rm(worker, { recursive: true, force: true });
}
