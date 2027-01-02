import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { withEnvironmentDatabase } from "../infra-plan.mjs";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { root } from "./evidence.mjs";

function stagingDeploy(candidate) {
  const env = process.env;
  const { runId, commit, url, completedAt } = JSON.parse(env.CLOCKGROVE_STAGING_DEPLOY);
  assert.equal(commit, candidate);
  assert.match(runId, /^\d+$/u);
  assert.equal(url, `https://github.com/clockgrove/clockgrove/actions/runs/${runId}`);
  assert.equal(completedAt, env.CLOCKGROVE_STAGING_DEPLOY_COMPLETED_AT);
  assert.match(completedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u);
  assert.match(String(Date.parse(completedAt)), /^\d{13}$/u);
  return { runId, commit, url, completedAt };
}

export async function wave8Continuity(mode) {
  assert(mode === "start" || mode === "resume");
  const candidate = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { localPreview, hostedPreview } = await import("../../apps/runtime/local/qualify-wave7.ts");
  const env = process.env;
  const target = env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  if (target === undefined) {
    const marker = `wave8-${candidate}-local`;
    const preview = await localPreview(mode, marker);
    return { candidate, deploy: null, marker, status: "hosted only", preview };
  }
  assert.equal(target, "staging");
  const deploy = stagingDeploy(candidate);
  const deployedAt = Date.parse(deploy.completedAt);
  const directory = path.resolve(env.CLOCKGROVE_CLOUD_WORLD);
  assert.equal(directory, path.join(root, "worlds/fixture"));
  const world = await readWorld(directory);
  const { config } = await readWorldEnvironment(world, target);
  assert.equal(config.domains.runtime, "staging.clockgrove.dev");
  const { testOwner, trustedIssuers } = config.authentication;
  const issuer = trustedIssuers.find((entry) => entry.issuer === testOwner.issuer);
  const { previousMarker } = await import("../../apps/runtime/local/wave8-continuity.ts");
  return withEnvironmentDatabase(
    target,
    async (connectionString) => {
      const marker =
        mode === "start"
          ? `wave8-${candidate}-${deployedAt}`
          : await previousMarker(connectionString, directory, candidate, deployedAt);
      const preview = await hostedPreview(
        mode,
        marker,
        connectionString,
        directory,
        `https://${config.domains.runtime}`,
        issuer,
        testOwner.subject,
      );
      return { candidate, deploy, marker, status: "passed", preview };
    },
    world,
  );
}
