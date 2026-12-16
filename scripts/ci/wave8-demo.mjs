import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { root } from "./evidence.mjs";
import { stagingOwner } from "./staging-runtime.mjs";

export async function wave8Demo({ candidate, deploy }) {
  assert.match(candidate, /^[a-f0-9]{40}$/u);
  const identity = { name: "demo", candidate, deploy };
  const env = process.env;
  if (env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) {
    assert.equal(deploy, null);
    execFileSync(
      "pnpm",
      ["test:runtime", "apps/runtime/test/qualification.journey.postgres.test.ts"],
      { cwd: root, stdio: "inherit" },
    );
    return { ...identity, status: "hosted only", calls: 0 };
  }
  assert.equal(env.CLOCKGROVE_CLOUD_ENVIRONMENT, "staging");
  assert.equal(deploy.commit, candidate);
  assert.deepEqual(deploy, JSON.parse(env.CLOCKGROVE_STAGING_DEPLOY));
  const entry = JSON.parse(
    await readFile(new URL("../../tests/ci/wave8-entry.json", import.meta.url), "utf8"),
  );
  const pin = entry.routes.find(({ id }) => id === "production-demo");
  const { origin, token, scope } = await stagingOwner();
  assert.equal(origin, "https://staging.clockgrove.dev");
  const response = await fetch(new URL("/v1/runtime/qualification/wave8/demo", origin), {
    method: "POST",
    redirect: "error",
    // Cloud journey deadline, including the primary route's 60s timeout.
    signal: AbortSignal.timeout(120_000),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-qualification-candidate": candidate,
    },
    body: JSON.stringify(scope),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  const { version, responseModel, inputTokens, outputTokens, costMicrousd } = result;
  assert(
    typeof responseModel === "string" &&
      /^(?:anthropic\/)?claude-opus-5[.-]5$/u.test(responseModel),
  );
  assert(
    typeof version === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(version),
  );
  assert(result.candidate === candidate && result.status === "passed" && result.calls === 1);
  assert(
    result.alias === pin.alias && result.gateway === pin.gateway && result.model === pin.model,
  );
  assert(
    result.semanticInvariantViolations === 0 &&
      pin.varianceBudget.semanticInvariantViolations === 0,
  );
  for (const count of [inputTokens, outputTokens, costMicrousd])
    assert(Number.isSafeInteger(count) && count > 0);
  return {
    ...identity,
    status: "passed",
    version,
    responseModel,
    alias: pin.alias,
    gateway: pin.gateway,
    model: pin.model,
    calls: 1,
    semanticInvariantViolations: 0,
    inputTokens,
    outputTokens,
    costMicrousd,
  };
}
