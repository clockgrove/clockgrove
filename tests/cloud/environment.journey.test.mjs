// The cloud suite, run by `pnpm test:cloud [environment]`. Every environment plans reproducibly
// with no pending change; `local` and `ci` own nothing. A hosted environment is also probed through
// its deployed HTTPS origin. One with a test owner (`authentication.testOwner`) is reached through
// the client SDK with a short-lived token of its test issuer, which `TRUSTED_ISSUER_KEYS` signs,
// and as that owner replays a consumed Queue message to show a duplicate delivery adds no effect.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FIXTURE_PACK,
  fixtureWorldScope,
  localWorldBirth,
  localWorldSource,
  mintTestOwnerToken,
} from "../../apps/runtime/local/hosted-fixture.ts";
import { ownerJourney } from "../../apps/runtime/test/owner-journey.ts";
import { duplicateQueueDelivery } from "../../apps/runtime/test/queue-delivery.ts";
import { advanceCommand } from "../../apps/runtime/test/world-fixture.ts";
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
  const ownerIssuer = () => {
    const keys = process.env.TRUSTED_ISSUER_KEYS;
    if (!keys) throw new Error("the test owner's journey needs TRUSTED_ISSUER_KEYS");
    const issuer = config.authentication.trustedIssuers.find(
      (entry) => entry.issuer === testOwner.issuer,
    );
    return { issuer, keys };
  };
  it.runIf(testOwner !== undefined)(
    "reaches the fixture world as its test owner, and is refused once the token expires",
    async () => {
      const { issuer, keys } = ownerIssuer();
      await ownerJourney({
        origin,
        issuer,
        subject: testOwner.subject,
        keys,
        scope: await fixtureWorldScope(),
        lifetimeSeconds: 30,
      });
    },
    120_000,
  );

  it.runIf(testOwner !== undefined)(
    "a duplicate Queue delivery adds no effect, and the committed message is consumed",
    async () => {
      const { issuer, keys } = ownerIssuer();
      const { token } = await mintTestOwnerToken(issuer, testOwner.subject, keys, 300);
      const { birth } = await localWorldBirth(await localWorldSource(FIXTURE_PACK));
      await duplicateQueueDelivery({
        request: async (pathname, body) => {
          const response = await fetch(new URL(pathname, origin), {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
          });
          return { status: response.status, body: await response.json() };
        },
        scope: await fixtureWorldScope(),
        advance: (id, through) => advanceCommand({ birth }, id, through, null),
        commandId: `queue-duplicate-${Date.now()}`,
        deadlineMs: 120_000,
        settle: () => new Promise((resolve) => setTimeout(resolve, 15_000)),
      });
    },
    240_000,
  );
});
