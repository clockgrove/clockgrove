// The cloud suite, run by `pnpm test:cloud [environment]`. Every environment plans reproducibly
// with no pending change; `local` and `ci` own nothing. A hosted environment is also probed through
// its deployed HTTPS origin. One with a test owner (`authentication.testOwner`) is reached through
// the client SDK with a short-lived token of its test issuer, which `TRUSTED_ISSUER_KEYS` signs.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureWorldScope, mintTestOwnerToken } from "../../apps/runtime/local/hosted-fixture.ts";
import { ApiRefusal, WorldClient } from "../../packages/client/src/index.ts";
import { root } from "../../scripts/ci/evidence.mjs";
import { withEnvironmentPlans, zeroResource } from "../../scripts/infra-plan.mjs";

const target = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT;
if (!target) throw new Error("run the cloud suite with pnpm test:cloud [environment]");
const config = JSON.parse(
  await readFile(path.join(root, `infra/environments/${target}.json`), "utf8"),
);

it(`plans ${target} reproducibly with no pending change`, async () => {
  const [first, second] = await withEnvironmentPlans(target, async (plan) => [
    await plan(),
    await plan(),
  ]);
  expect(second.changeDigest).toBe(first.changeDigest);
  expect(first.pending).toEqual([]);
  if (zeroResource(target)) expect(first.resources).toBe(0);
}, 600_000);

describe.runIf(!zeroResource(target))(`deployed ${target} runtime`, () => {
  // The runtime's own origin, as the deploy derives `RUNTIME_ORIGIN`.
  const origin = `https://${config.domains.runtime}`;
  it("refuses an unauthenticated runtime request", async () => {
    const response = await fetch(new URL("/v1/runtime/world-directory", origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(30_000),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "authentication_refused" });
  });

  const testOwner = config.authentication.testOwner;
  it.runIf(testOwner !== undefined)(
    "reaches the fixture world as its test owner, and is refused once the token expires",
    async () => {
      const keys = process.env.TRUSTED_ISSUER_KEYS;
      if (!keys) throw new Error("the test owner's journey needs TRUSTED_ISSUER_KEYS");
      const issuer = config.authentication.trustedIssuers.find(
        (entry) => entry.issuer === testOwner.issuer,
      );
      // Short-lived: the runtime allows no clock tolerance, so expiry is exact at `exp`.
      const { token, expiresAt } = await mintTestOwnerToken(issuer, testOwner.subject, keys, 30);
      const scope = await fixtureWorldScope();
      const correlations = [];
      const world = new WorldClient(origin, {
        fetch: (url, init) => {
          const correlationId = randomUUID();
          correlations.push(correlationId);
          return fetch(url, {
            ...init,
            headers: { ...init?.headers, "x-correlation-id": correlationId },
          });
        },
      });
      const read = () =>
        world.readWorldStatus(async () => token, scope, AbortSignal.timeout(30_000));
      // The SDK refuses an answer about any other scope than the one asked for.
      expect(await read()).toMatchObject(scope);
      const wait = expiresAt * 1000 + 2_000 - Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, wait)));
      const refused = await read().then(
        () => undefined,
        (error) => error,
      );
      expect(refused).toBeInstanceOf(ApiRefusal);
      expect(refused.status).toBe(401);
      expect(correlations).toHaveLength(2);
    },
    120_000,
  );
});
