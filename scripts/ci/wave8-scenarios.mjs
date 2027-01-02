import assert from "node:assert/strict";
import { stagingOwner } from "./staging-runtime.mjs";

// Deployed simulator replays are one prerequisite of scenario qualification.
export async function wave8ScenarioReplays({ candidate, deploy }, products = false) {
  assert.match(candidate, /^[a-f0-9]{40}$/u);
  const identity = { name: products ? "scenarios" : "scenario-replays", candidate, deploy };
  const env = process.env;
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { localScenarioReplays, hostedScenarioReplays } = await import(
    "../../apps/runtime/local/wave8-scenarios.ts"
  );
  if (env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) {
    assert.equal(deploy, null);
    return {
      ...identity,
      status: "hosted only",
      ...(await localScenarioReplays(candidate, products)),
    };
  }
  assert.equal(env.CLOCKGROVE_CLOUD_ENVIRONMENT, "staging");
  assert.equal(deploy.commit, candidate);
  assert.deepEqual(deploy, JSON.parse(env.CLOCKGROVE_STAGING_DEPLOY));
  return {
    ...identity,
    status: "passed",
    ...(await hostedScenarioReplays(candidate, stagingOwner, products)),
  };
}
