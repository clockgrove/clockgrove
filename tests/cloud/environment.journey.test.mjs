// The cloud suite, run by `pnpm test:cloud [environment] [--world <dir>]`. Every environment plans reproducibly
// with no pending change; `local` and `ci` own nothing. A hosted environment is also probed through
// its deployed HTTPS origin. One with a test owner (`authentication.testOwner`) is reached through
// the client SDK with a short-lived token of its test issuer, which `TRUSTED_ISSUER_KEYS` signs,
// and as that owner replays a consumed Queue message to show a duplicate delivery adds no effect,
// counted in the environment's canonical database. A missed delivery is made in the environment's
// canonical database, as its owner: the message's post-commit claim is refused until the test
// owner, an operator of the deployed world, runs the cron's reconciliation through
// `reconcile-publication`, and its effects are counted. The cron itself is covered locally.
// When the runtime answers a Queue check's request with a server failure, the check's error also
// carries that command's Workers Logs records, fixed-vocabulary fields only
// (scripts/ci/workers-logs.mjs; the token needs Workers Observability Read).
// A world whose pack declares a visitor policy and whose Worker binds `PRIVATE_GAME_DO` starts a
// guest private game with no credential and plays one action; any other answers
// `private-games-not-served`.
// With a world (CLOCKGROVE_CLOUD_WORLD), its cloud check (scripts/world/cloud-check.mjs) confirms
// queues, recovery, the database and limits, the Worker's rate-limiting binding included: for each
// of its environments on `local` and `ci`, for the deployed one otherwise.
//
// Waits end on facts. Work that only waits on something else (the two OpenTofu plans, the world's
// cloud check, the owner's token running out, the database's OpenTofu outputs) starts when the file
// starts and runs beside the runtime checks, as do the two Queue deliveries, ordered only where they
// share a table; each test awaits its own.

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintTestOwnerToken } from "../../apps/runtime/local/hosted-fixture.ts";
import {
  localWorldBirth,
  localWorldSource,
  privateGameDefinition,
  worldScope,
} from "../../apps/runtime/local/world-pack.ts";
import { guestGameProbe, privateGamesNotServed } from "../../apps/runtime/test/guest-game-probe.ts";
import { ownerJourney } from "../../apps/runtime/test/owner-journey.ts";
import { queueDeliveries, reconcilePublication } from "../../apps/runtime/test/queue-delivery.ts";
import { advanceCommand } from "../../apps/runtime/test/world-fixture.ts";
import { root } from "../../scripts/ci/evidence.mjs";
import { explainRuntimeFailure } from "../../scripts/ci/workers-logs.mjs";
import {
  withEnvironmentDatabase,
  withEnvironmentPlans,
  zeroResource,
} from "../../scripts/infra-plan.mjs";
import { worldCloudCheck } from "../../scripts/world/cloud-check.mjs";
import {
  readWorld,
  readWorldEnvironment,
  worldEnvironments,
} from "../../scripts/world/repository.mjs";

const { Client } = createRequire(path.join(root, "apps/runtime/package.json"))("pg");
const target = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT;
if (!target) throw new Error("run the cloud suite with pnpm test:cloud [environment]");
const checkedWorld = process.env.CLOCKGROVE_CLOUD_WORLD
  ? await readWorld(process.env.CLOCKGROVE_CLOUD_WORLD)
  : undefined;
// A hosted environment is a world's; `local` and `ci` are Clockgrove's own.
const world = zeroResource(target) ? undefined : (checkedWorld ?? (await readWorld("")));
const config = world
  ? (await readWorldEnvironment(world, target)).config
  : JSON.parse(await readFile(path.join(root, `infra/environments/${target}.json`), "utf8"));

// Starts `operation` now; the returned promise is awaited by a test, which reports its failure.
const started = (operation) => {
  const promise = operation();
  promise.catch(() => {});
  return promise;
};

let plans;
let cloudChecked;
beforeAll(() => {
  plans = started(() =>
    withEnvironmentPlans(target, async (plan) => [await plan(), await plan()], world),
  );
  if (checkedWorld !== undefined) cloudChecked = started(cloudCheck);
});

// The world's cloud check of each environment checked.
async function cloudCheck() {
  const environments = zeroResource(target) ? await worldEnvironments(checkedWorld) : [target];
  const configs = await Promise.all(
    environments.map(async (name) => ({
      name,
      config: (await readWorldEnvironment(checkedWorld, name)).config,
    })),
  );
  const reports = [];
  for (const { name } of configs) reports.push(await worldCloudCheck(checkedWorld, name));
  return { environments, configs, reports };
}

describe.runIf(!zeroResource(target))(`deployed ${target} runtime`, () => {
  // The runtime's own origin, as the deploy derives `RUNTIME_ORIGIN`.
  const origin = `https://${config.domains.runtime}`;
  // The runtime answers JSON, refusals and failures included. Any other answer (a platform error
  // page, an empty 5xx) fails naming its route, status, ray and body, never as a JSON syntax error.
  const answered = async (response, pathname) => {
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      const header = (name) => response.headers.get(name) ?? "none";
      throw new Error(
        `${pathname} answered ${response.status} without JSON (cf-ray ${header("cf-ray")}, server ${header("server")}, content-type ${header("content-type")}): ${JSON.stringify(text.slice(0, 200))}`,
      );
    }
  };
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

  // Hosted private games are served where the pack defines one and the Worker binds its store.
  const servesPrivateGames = async () => {
    const { wrangler } = await readWorldEnvironment(world, target);
    const bound = (wrangler.durable_objects?.bindings ?? []).some(
      ({ name }) => name === "PRIVATE_GAME_DO",
    );
    return (
      bound && (await privateGameDefinition(await localWorldSource(world.directory))) !== undefined
    );
  };

  // Before any token: a credential that is no token. A runtime that trusts an issuer reads it and
  // refuses it as `malformed-token`; private games are their guests' issuer. One that trusts no
  // issuer answers `unknown-issuer` to everything. Where an issuer is declared, that answer means
  // its `identity_configuration_unavailable` record in Workers Logs names the cause.
  it("has the identity configuration its world declares: a credential that is no token is refused", async () => {
    const trustsNobody =
      config?.authentication.trustedIssuers?.length === 0 && !(await servesPrivateGames());
    const response = await fetch(new URL("/v1/runtime/world-directory", origin), {
      method: "POST",
      headers: { authorization: "Bearer not-a-token", "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(30_000),
    });
    expect(
      [response.status, await answered(response, "/v1/runtime/world-directory")],
      "the deployed runtime has no identity configuration (see identity_configuration_unavailable in Workers Logs)",
    ).toEqual([
      401,
      {
        error: "authentication_refused",
        reason: trustsNobody ? "unknown-issuer" : "malformed-token",
      },
    ]);
  });

  it("starts a guest private game and plays one action, or serves none", async () => {
    if (!(await servesPrivateGames())) {
      await privateGamesNotServed(origin);
      return;
    }
    const { token, identity } = await guestGameProbe(origin);
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    expect({ aud: claims.aud, iss: claims.iss, issuer: identity.issuer }).toEqual({
      aud: origin,
      iss: `${origin}/private-games`,
      issuer: `${origin}/private-games`,
    });
  }, 60_000);

  const testOwner = config.authentication.testOwner;
  const ownerIssuer = () => {
    const keys = process.env.TRUSTED_ISSUER_KEYS;
    if (!keys) throw new Error("the test owner's journey needs TRUSTED_ISSUER_KEYS");
    const issuer = config.authentication.trustedIssuers.find(
      (entry) => entry.issuer === testOwner.issuer,
    );
    return { issuer, keys };
  };

  // The environment's canonical database, as its owner: OpenTofu's outputs are read once, for the
  // file's connection and the one the duplicate Queue delivery holds its transaction on. Never
  // prints the connection or its parameters.
  const openDatabase = async () => {
    const connectionString = await withEnvironmentDatabase(target, async (url) => url, world);
    const clients = [new Client({ connectionString }), new Client({ connectionString })];
    const sql = (client) => async (text) => {
      const results = await client.query(text);
      const last = Array.isArray(results) ? results.at(-1) : results;
      const row = last?.rows?.[0];
      return row === undefined ? "" : String(Object.values(row)[0]);
    };
    for (const client of clients) client.on("error", () => {});
    const connected = await Promise.allSettled(clients.map((client) => client.connect()));
    const failed = connected.find(({ status }) => status === "rejected");
    if (failed) {
      await Promise.allSettled(clients.map((client) => client.end()));
      throw failed.reason;
    }
    return { clients, sql: sql(clients[0]), session: sql(clients[1]) };
  };

  let database;
  let journey;
  let birth;
  beforeAll(() => {
    if (testOwner === undefined) return;
    database = started(openDatabase);
    birth = started(
      async () => (await localWorldBirth(await localWorldSource(world.directory))).birth,
    );
    // The journey waits out its token, so it runs beside the Queue checks.
    journey = started(async () => {
      const { issuer, keys } = ownerIssuer();
      return ownerJourney({
        origin,
        issuer,
        subject: testOwner.subject,
        keys,
        scope: await worldScope(world.directory),
        // Long enough for the first read to reach a cold database, and no longer.
        lifetimeSeconds: 10,
      });
    });
  });
  afterAll(async () => {
    const opened = await database?.catch(() => undefined);
    await Promise.allSettled(opened?.clients.map((client) => client.end()) ?? []);
  });

  const asOwner = async (lifetimeSeconds) => {
    const { issuer, keys } = ownerIssuer();
    const { token } = await mintTestOwnerToken(issuer, testOwner.subject, keys, lifetimeSeconds);
    // The born world `advanceCommand` takes, apart from the repository `world` names.
    const born = { birth: await birth };
    const owner = {
      serverFailed: false,
      request: async (pathname, body) => {
        const response = await fetch(new URL(pathname, origin), {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        if (response.status >= 500) owner.serverFailed = true;
        return { status: response.status, body: await answered(response, pathname) };
      },
      scope: await worldScope(world.directory),
      advance: (id, through) => advanceCommand(born, id, through, null),
    };
    return owner;
  };

  // When the runtime answered a request of `operation` with a server failure, the failure's own
  // record from Workers Logs (fixed-vocabulary fields only) is added to the test's error. The
  // lookup runs only then, and ends on the record's arrival or 5 s before the test's own limit.
  const explained = async (owner, commandId, timeoutMs, operation) => {
    const since = Date.now();
    try {
      return await operation();
    } catch (error) {
      if (owner.serverFailed) {
        const lines = await explainRuntimeFailure({
          accountId: config.safeIds.cloudflareAccountId,
          scriptName: config.resources.worker,
          token: process.env.CLOUDFLARE_API_TOKEN,
          id: commandId,
          since,
          deadline: Math.min(Date.now() + 60_000, since + timeoutMs - 5_000),
        });
        if (error instanceof Error) error.message = [error.message, ...lines].join("\n");
      }
      throw error;
    }
  };

  // The canonical database on the file's shared connection, once its OpenTofu outputs are read: a
  // scenario's HTTP steps do not wait for them.
  const canonical = async (text) => (await database).sql(text);

  // The two Queue deliveries, started at once, each as its own owner, while the database's outputs
  // are still read: the duplicate needs the database only once its command is answered, and the
  // missed delivery starts once that command's message is published. `queueDeliveries` orders them
  // where they share the dispatch table. Each test awaits its own.
  let deliveries;
  beforeAll(() => {
    if (testOwner === undefined) return;
    deliveries = started(async () => {
      const [duplicateOwner, missedOwner] = await Promise.all([asOwner(300), asOwner(300)]);
      const stamp = Date.now();
      const duplicateId = `queue-duplicate-${stamp}`;
      const missedId = `queue-missed-${stamp}`;
      const runs = queueDeliveries(
        {
          ...missedOwner,
          commandId: missedId,
          deadlineMs: 120_000,
          sql: canonical,
          reconcile: (messageId) => reconcilePublication(missedOwner, messageId),
        },
        {
          ...duplicateOwner,
          commandId: duplicateId,
          deadlineMs: 120_000,
          sql: canonical,
          // Its own connection, so a transaction spans its calls and nothing else runs in it.
          session: async (operation) => operation((await database).session),
        },
      );
      return {
        duplicate: started(() =>
          explained(duplicateOwner, duplicateId, 240_000, () => runs.duplicate),
        ),
        missed: started(() => explained(missedOwner, missedId, 300_000, () => runs.missed)),
      };
    });
  });

  it.runIf(testOwner !== undefined)(
    "a duplicate Queue delivery adds no effect, and the committed message is consumed",
    async () => {
      await (await deliveries).duplicate;
    },
    240_000,
  );

  it.runIf(testOwner !== undefined)(
    "a missed Queue delivery is reconciled by the operator's reconcile and leaves each effect exactly once",
    async () => {
      await (await deliveries).missed;
    },
    300_000,
  );

  it.runIf(testOwner !== undefined)(
    "reaches the fixture world as its test owner, and is refused once the token expires",
    async () => {
      await journey;
    },
    120_000,
  );
});

// The fixture world's namespaces, the first four bytes of the SHA-256 of each environment's
// resource prefix (`clockgrove-clockgrove-test-world--staging--`) modulo 2^31 - 1, plus one.
const fixtureNamespaces = { staging: "816285449", development: "924139710" };

const named = checkedWorld
  ? `world ${checkedWorld.id} ${checkedWorld.packVersion} at ${checkedWorld.clockgroveCommit}`
  : "no world";
describe.runIf(checkedWorld !== undefined)(named, () => {
  it("confirms queues, recovery, the database and limits for each environment checked", async () => {
    const { environments, configs, reports } = await cloudChecked;
    expect(environments).not.toEqual([]);
    // A hosted run's no-change plan shows the applied environment is the configuration checked.
    for (const [index, { name: environment, config }] of configs.entries()) {
      const report = reports[index];
      expect(report.world).toEqual({ id: checkedWorld.id, packVersion: checkedWorld.packVersion });
      expect(report.environment).toBe(environment);
      const declared = Object.values(config.resources.queues);
      expect(declared).not.toEqual([]);
      expect(report.queues.map(({ name, deadLetter }) => ({ name, deadLetter }))).toEqual(declared);
      expect(report.recovery).toEqual({
        reconciliationCron: "*/5 * * * *",
        deadLetters: declared.map(({ deadLetter }) => deadLetter),
        databaseHistorySeconds: config.retention.databaseSeconds,
        backupsBucket: config.resources.buckets.backups,
      });
      expect(report.database).toMatchObject({
        hyperdrive: config.resources.hyperdrive,
        database: config.resources.database.database,
      });
      expect(report.limits.requestLimit).toEqual({
        name: "REQUEST_LIMIT",
        namespace_id:
          checkedWorld.id === "clockgrove.test-world"
            ? fixtureNamespaces[environment]
            : expect.stringMatching(/^[1-9][0-9]{0,9}$/u),
        simple: { limit: config.budgets.requestsPerMinute, period: 60 },
      });
      expect(Number(report.limits.requestLimit.namespace_id)).toBeLessThan(2 ** 31);
    }
    // Each environment counts its own requests: no two share a rate-limiting namespace.
    const namespaces = reports.map(({ limits }) => limits.requestLimit.namespace_id);
    expect(new Set(namespaces).size).toBe(namespaces.length);
  }, 600_000);
});

// Last, so the runtime checks run while OpenTofu plans.
it(`plans ${target} reproducibly with no pending change`, async () => {
  const [first, second] = await plans;
  expect(second.changeDigest).toBe(first.changeDigest);
  expect(first.pending).toEqual([]);
  if (zeroResource(target)) expect(first.resources).toBe(0);
}, 600_000);
