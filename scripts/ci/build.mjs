import "../feature-lists.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { writeSourceLists } from "../source-lists.mjs";
import { root, subprocessEvidence } from "./evidence.mjs";

writeSourceLists(root);

const directory = process.argv[2];
if (!directory || !path.isAbsolute(directory)) throw new Error("explicit build directory required");
await mkdir(directory, { recursive: true });
assert.deepEqual(await readdir(directory), [], "refuse overwriting prior build artifacts");
// A destination at a fixed depth under the source keeps esbuild's source-map paths, and so the
// digest, deterministic. Each build has its own directory there, so concurrent builds
// (`world:deploy --plan` of several worlds at once) never wait for each other.
await mkdir(path.join(root, "apps/runtime/.wrangler"), { recursive: true });
const worker = await mkdtemp(path.join(root, "apps/runtime/.wrangler/clockgrove-release-build-"));

// One Wrangler bundle into its own directory under `worker`, then copied to `directory`. Its result
// has spawnSync's shape (status, signal, error) for subprocessEvidence.
async function bundle(config, artifact, date) {
  const output = path.join(worker, artifact);
  const child = spawn(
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
  const result = await new Promise((resolve) => {
    child.once("error", (error) => resolve({ status: null, signal: null, error }));
    child.once("exit", (status, signal) => resolve({ status, signal }));
  });
  const observed = subprocessEvidence(result);
  if (observed.status !== "passed")
    throw new Error(
      `candidate ${artifact} bundle failed: ${JSON.stringify(observed)}; usage unknown`,
    );
  await cp(output, path.join(directory, artifact), { recursive: true });
}

try {
  const date = execFileSync("git", ["show", "-s", "--format=%cI", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  // The two Workers share no output and neither reads the other's: bundle them together, so the
  // fixture's bundle adds no time to the runtime's (world:deploy --plan builds on every plan).
  // allSettled: a failed bundle is reported only once the other's Wrangler has exited.
  const results = await Promise.allSettled([
    bundle("ci", "worker", date),
    bundle("mcp-fixture", "mcp-fixture", date),
  ]);
  const failed = results.find(({ status }) => status === "rejected");
  if (failed) throw failed.reason;
} finally {
  await rm(worker, { recursive: true, force: true });
}
