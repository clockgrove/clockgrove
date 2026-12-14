// The cloud suite, run by `pnpm test:cloud [environment] [--world <dir>]`. Every environment plans reproducibly
// with no pending change; `local` and `ci` own nothing. A hosted environment is also probed through
// its deployed HTTPS origin. One with a test owner (`authentication.testOwner`) is reached through
// the client SDK with a short-lived token of its test issuer, which `TRUSTED_ISSUER_KEYS` signs,
// and as that owner replays a consumed Queue message to show a duplicate delivery adds no effect,
// counted in the environment's canonical database. A missed delivery is made in the environment's canonical database, as its owner: the message's
// post-commit claim is refused until the deployed cron reconciles it, and its effects are counted.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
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
import {
  duplicateQueueDelivery,
  missedQueueDelivery,
} from "../../apps/runtime/test/queue-delivery.ts";
import { advanceCommand } from "../../apps/runtime/test/world-fixture.ts";
import { root } from "../../scripts/ci/evidence.mjs";
import {
  withEnvironmentDatabase,
  withEnvironmentPlans,
  zeroResource,
} from "../../scripts/infra-plan.mjs";
import { readWorld, readWorldEnvironment } from "../../scripts/world/repository.mjs";

const { Client } = createRequire(path.join(root, "apps/runtime/package.json"))("pg");
const target = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT;
if (!target) throw new Error("run the cloud suite with pnpm test:cloud [environment]");
// A hosted environment is a world's; `local` and `ci` are Clockgrove's own.
const world = zeroResource(target)
  ? undefined
  : await readWorld(process.env.CLOCKGROVE_CLOUD_WORLD ?? "");
const config = world
  ? (await readWorldEnvironment(world, target)).config
  : JSON.parse(await readFile(path.join(root, `infra/environments/${target}.json`), "utf8"));

it(`plans ${target} reproducibly with no pending change`, async () => {
  const [first, second] = await withEnvironmentPlans(
    target,
    async (plan) => [await plan(), await plan()],
    world,
  );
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

  // Before any token: a credential that is no token. A runtime with identity configuration reads it
  // and refuses it as `malformed-token`. One without trusts no issuer and answers `unknown-issuer`
  // to everything; its `identity_configuration_unavailable` record in Workers Logs names the cause.
  it("has identity configuration: a credential that is no token is refused as malformed", async () => {
    const response = await fetch(new URL("/v1/runtime/world-directory", origin), {
      method: "POST",
      headers: { authorization: "Bearer not-a-token", "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(30_000),
    });
    expect(
      [response.status, await response.json()],
      "the deployed runtime has no identity configuration (see identity_configuration_unavailable in Workers Logs)",
    ).toEqual([401, { error: "authentication_refused", reason: "malformed-token" }]);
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

  const asOwner = async (lifetimeSeconds) => {
    const { issuer, keys } = ownerIssuer();
    const { token } = await mintTestOwnerToken(issuer, testOwner.subject, keys, lifetimeSeconds);
    const { birth } = await localWorldBirth(await localWorldSource(FIXTURE_PACK));
    return {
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
    };
  };

  // Runs `operation` with SQL as the environment's canonical database owner. Never prints the
  // connection or its parameters.
  const asDatabaseOwner = (operation) =>
    withEnvironmentDatabase(
      target,
      async (connectionString) => {
        const client = new Client({ connectionString });
        client.on("error", () => {});
        await client.connect();
        try {
          return await operation(async (text) => {
            const results = await client.query(text);
            const last = Array.isArray(results) ? results.at(-1) : results;
            const row = last?.rows?.[0];
            return row === undefined ? "" : String(Object.values(row)[0]);
          });
        } finally {
          await client.end().catch(() => {});
        }
      },
      world,
    );

  it.runIf(testOwner !== undefined)(
    "a missed Queue delivery is reconciled by the cron and leaves each effect exactly once",
    async () => {
      const owner = await asOwner(900);
      await asDatabaseOwner((sql) =>
        missedQueueDelivery({
          ...owner,
          commandId: `queue-missed-${Date.now()}`,
          // The world-reactions cron runs every five minutes.
          deadlineMs: 420_000,
          sql,
        }),
      );
    },
    900_000,
  );

  it.runIf(testOwner !== undefined)(
    "a duplicate Queue delivery adds no effect, and the committed message is consumed",
    async () => {
      const owner = await asOwner(300);
      await asDatabaseOwner((sql) =>
        duplicateQueueDelivery({
          ...owner,
          commandId: `queue-duplicate-${Date.now()}`,
          deadlineMs: 120_000,
          settle: () => new Promise((resolve) => setTimeout(resolve, 15_000)),
          sql,
        }),
      );
    },
    240_000,
  );
});
