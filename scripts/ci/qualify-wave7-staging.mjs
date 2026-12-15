import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { withEnvironmentDatabase } from "../infra-plan.mjs";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { root } from "./evidence.mjs";

async function run() {
  const {
    positionals: [mode],
    values: { out },
  } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" } },
  });
  assert(out && (mode === "start" || mode === "resume"));
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { localPreview, hostedPreview } = await import("../../apps/runtime/local/qualify-wave7.ts");
  const candidate = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const runId = `wave7-${candidate}`;
  const env = process.env;
  const target = env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  let result;
  if (target === undefined) {
    result = await localPreview(mode, runId);
  } else {
    assert.equal(target, "staging");
    const directory = path.resolve(env.CLOCKGROVE_CLOUD_WORLD);
    assert.equal(directory, path.join(root, "worlds/fixture"));
    const world = await readWorld(directory);
    const { config } = await readWorldEnvironment(world, target);
    const { testOwner, trustedIssuers } = config.authentication;
    const issuer = trustedIssuers.find((entry) => entry.issuer === testOwner.issuer);
    result = await withEnvironmentDatabase(
      target,
      (connectionString) =>
        hostedPreview(
          mode,
          runId,
          connectionString,
          world.directory,
          `https://${config.domains.runtime}`,
          issuer,
          testOwner.subject,
        ),
      world,
    );
  }
  const status = target === undefined ? "hosted only" : "passed";
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, "wave7.json"), `${JSON.stringify({ status, ...result })}\n`, {
    flag: "wx",
  });
  console.log(`Wave 7 ${mode}: ${status}`);
}

try {
  await run();
} catch {
  console.error("Wave 7 authoring qualification failed");
  process.exitCode = 1;
}
