import assert from "node:assert/strict";
import path from "node:path";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { root } from "./evidence.mjs";

/** Use the deployed fixture's test owner, as in tests/cloud/environment.journey.test.mjs. */
export async function stagingOwner() {
  const env = process.env;
  assert.equal(env.CLOCKGROVE_CLOUD_ENVIRONMENT, "staging");
  const directory = path.resolve(env.CLOCKGROVE_CLOUD_WORLD);
  assert.equal(directory, path.join(root, "worlds/fixture"));
  const { config } = await readWorldEnvironment(await readWorld(directory), "staging");
  const { trustedIssuers, testOwner } = config.authentication;
  const issuer = trustedIssuers.find((entry) => entry.issuer === testOwner.issuer);
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { mintTestOwnerToken } = await import("../../apps/runtime/local/hosted-fixture.ts");
  const { worldScope } = await import("../../apps/runtime/local/world-pack.ts");
  const scope = await worldScope(directory);
  const origin = `https://${config.domains.runtime}`;
  // One cloud-suite request deadline plus the same allowance for delivery and clock skew.
  const timeout = 30_000;
  const { token } = await mintTestOwnerToken(
    issuer,
    testOwner.subject,
    env.TRUSTED_ISSUER_KEYS,
    (2 * timeout) / 1000,
  );
  return { origin, scope, token, timeout };
}

export async function stagingRuntime(pathname, candidate) {
  const { origin, scope, token, timeout } = await stagingOwner();
  const url = new URL(pathname, origin);
  assert.equal(url.origin, origin);
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(candidate === undefined ? {} : { "x-qualification-candidate": candidate }),
    },
    body: JSON.stringify(scope),
    signal: AbortSignal.timeout(timeout),
  });
  assert.equal(response.status, 200);
  return response.json();
}
