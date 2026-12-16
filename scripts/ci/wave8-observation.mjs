import assert from "node:assert/strict";
import { stagingOwner } from "./staging-runtime.mjs";

export async function wave8Observation({ candidate, deploy }) {
  assert.match(candidate, /^[a-f0-9]{40}$/u);
  const identity = { name: "observation", candidate, deploy };
  const env = process.env;
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { localObservation, hostedObservation } = await import(
    "../../apps/runtime/local/wave8-live.ts"
  );
  if (env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) {
    assert.equal(deploy, null);
    return { ...identity, status: "hosted only", requests: 0, ...(await localObservation()) };
  }
  assert.equal(env.CLOCKGROVE_CLOUD_ENVIRONMENT, "staging");
  assert.equal(deploy.commit, candidate);
  assert.deepEqual(deploy, JSON.parse(env.CLOCKGROVE_STAGING_DEPLOY));
  return {
    ...identity,
    status: "passed",
    requests: 1,
    ...(await hostedObservation(await stagingOwner())),
  };
}
