// `pnpm run qualify:busy-place:staging --out <directory>`: the busy-place measurement
// (./busy-place.mjs) against a disposable world on staging, run by Qualification's dispatch-only
// `hosted` job (`hosted: qualify:busy-place:staging`) with the staging environment's approval and
// secrets (docs/runbooks/runtime.md, "Deployed busy place"). It provisions its own world, a copy of
// the fixture pack under a pack id marked disposable, and links a pool of client principals to it
// through the migration role; the measurement reads the mark back before any act, and archives the
// world and revokes the links and memberships at the end. It writes `busy-place.json` under --out
// and exits 0 only when the measurement passed and its world was cleaned up.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { durableObjectLocationHint } from "../../infra/check-configuration.mjs";
import { withEnvironmentDatabase } from "../infra-plan.mjs";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { DISPOSABLE_PACK_PREFIX, LIMITS, measureBusyPlace } from "./busy-place.mjs";
import {
  cloudflareAnalytics,
  neonConsumption,
  postgresStatistics,
  runtimePoints,
} from "./busy-place-meters.mjs";
import { root } from "./evidence.mjs";

const { Client } = createRequire(path.join(root, "apps/runtime/package.json"))("pg");
const WORLD = path.join(root, "worlds/fixture");
/** Clients are charged in turn to this many principals: 60 requests a minute each, 128 a second. */
const POOL = 128;
const CLIENT_GRANTS = ["runtime:world-observe", "runtime:world-command"];
const REQUEST_TIMEOUT_MS = 30_000;

/** The fixture pack renamed `packId` in `directory`, its seed projection hash recomputed. */
async function disposablePack(directory, packId) {
  await cp(path.join(WORLD, "reference"), directory, { recursive: true });
  const file = path.join(directory, "manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  manifest.id = packId;
  await writeFile(file, JSON.stringify(manifest));
  const { previewSeedProjection } = await import("../../packages/simulator/src/index.ts");
  const { localWorldSource } = await import("../../apps/runtime/local/world-pack.ts");
  const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
  const preview = await previewSeedProjection(await localWorldSource(directory), { sha256 });
  assert(preview.ok, "the disposable pack cannot be seeded");
  manifest.expectedSeedProjectionHash = preview.value.actual;
  await writeFile(file, JSON.stringify(manifest));
}

/** One short-lived connection for `operation`, so no idle one keeps the database awake. */
async function withClient(connectionString, operation) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 30_000 });
  client.on("error", () => {}); // Never print connection parameters on a disconnect.
  await client.connect();
  try {
    return await operation(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function run() {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out, "--out is required");
  const env = process.env;
  assert.equal(env.CLOCKGROVE_CLOUD_ENVIRONMENT, "staging", "staging only");
  assert.equal(path.resolve(env.CLOCKGROVE_CLOUD_WORLD), WORLD);
  for (const name of ["CLOUDFLARE_API_TOKEN", "NEON_API_KEY", "TRUSTED_ISSUER_KEYS"])
    assert(env[name]?.trim(), `missing ${name}`);
  const world = await readWorld(WORLD);
  const { config } = await readWorldEnvironment(world, "staging");
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { provisionHostedWorld, principalRows, mintTestOwnerToken } = await import(
    "../../apps/runtime/local/hosted-fixture.ts"
  );
  const { packWorld } = await import("../../apps/runtime/local/world-pack.ts");
  const { encodeCanonicalNode } = await import("../../packages/contracts/src/index.ts");

  const run = `r${env.GITHUB_RUN_ID ?? Date.now()}-${env.GITHUB_RUN_ATTEMPT ?? 1}`;
  const packId = `${DISPOSABLE_PACK_PREFIX}${run}`;
  const temporary = await mkdtemp(path.join(tmpdir(), "busy-place-"));
  const pack = path.join(temporary, "pack");
  await disposablePack(pack, packId);
  const { birth, firstSpace } = await packWorld(pack);
  const scope = { ...birth.world, spaceId: firstSpace };
  const { tenantId, worldId, timelineId } = scope;
  const issuer = config.authentication.trustedIssuers.find(
    (entry) => entry.issuer === config.authentication.testOwner.issuer,
  );
  const origin = `https://${config.domains.runtime}`;
  const principal = (client) => `principal-busy-place-${run}-${client % POOL}`;
  const subject = (client) => `busy-place-${run}-${client % POOL}`;

  const record = await withEnvironmentDatabase(
    "staging",
    async (connectionString) => {
      const sql = (text, values) =>
        withClient(connectionString, async (client) => (await client.query(text, values)).rows);
      try {
        assert.equal(
          await provisionHostedWorld(pack, connectionString, undefined, "staging"),
          "provisioned",
        );
        await withClient(connectionString, async (client) => {
          await client.query("BEGIN");
          for (let index = 0; index < POOL; index++)
            await client.query(
              principalRows(
                `busy-place-${run}-${index}`,
                principal(index),
                issuer.issuer,
                subject(index),
                scope,
                birth.spaces.map((space) => space.spaceId),
                CLIENT_GRANTS,
                ["public_scene"],
              ),
            );
          await client.query("COMMIT");
        });
      } catch (error) {
        await cleanUp(sql, tenantId, worldId, run).catch(() => {});
        throw error;
      }

      const tokens = new Map();
      const token = async (client) => {
        const held = tokens.get(client % POOL);
        if (held && held.expiresAt * 1000 - Date.now() > 15_000) return held.token;
        const minted = await mintTestOwnerToken(
          issuer,
          subject(client),
          env.TRUSTED_ISSUER_KEYS,
          60,
        );
        tokens.set(client % POOL, minted);
        return minted.token;
      };
      const post = async (body, bearer) => {
        const response = await fetch(new URL("/v1/runtime/commands", origin), {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const text = await response.text();
        let code = "";
        try {
          code = JSON.parse(text).error ?? "";
        } catch {}
        return { status: response.status, code };
      };
      const command = (client, sequence) => {
        const key = `busy-place-${run}-${sequence}`;
        return {
          schemaVersion: 1,
          ...scope,
          routingEpoch: "1",
          authorityEpoch: "1",
          command: encodeCanonicalNode({
            schemaVersion: 1,
            commandId: key,
            type: "world.weather.set",
            target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
            expected: {},
            issuedAt: birth.clock.wallEpoch,
            context: { version: 1, correlationId: `correlation-${key}`, requestId: key },
            attribution: {
              effectiveActorId: principal(client),
              causalRootActionId: `action-${key}`,
            },
            payload: { schemaVersion: 2, rainIntensity: 5000 },
          }),
        };
      };

      const account = config.safeIds.cloudflareAccountId;
      const token_ = env.CLOUDFLARE_API_TOKEN;
      const neon = neonConsumption({
        key: env.NEON_API_KEY,
        project: config.resources.database.project,
      });
      let sequence = 0;
      return measureBusyPlace({
        world: {
          marker: async () => {
            const [row] = await sql(
              `SELECT pack_id FROM clockgrove_birth.provisioning_cases
                WHERE tenant_id = $1 AND case_id = $2 AND status = 'ready'`,
              [tenantId, `case-${worldId}`],
            );
            return { packId: row?.pack_id, worldId };
          },
          placement: async () => ({
            owner: { locationHint: durableObjectLocationHint(config.resources.database.region) },
            database: {
              region: config.resources.database.region,
              reported: await neon.region().catch((error) => `left out: ${error.message}`),
            },
          }),
          // An unauthenticated command reaches the Worker and is refused before any owner.
          probe: () => post({}),
          act: async (client) => post(command(client, sequence++), await token(client)),
          cleanUp: () => cleanUp(sql, tenantId, worldId, run),
        },
        meters: {
          lane: runtimePoints({
            token: token_,
            account,
            dataset: config.resources.analytics,
            worldId,
          }),
          providers: [
            cloudflareAnalytics({ token: token_, account, script: config.resources.worker }),
            neon,
            postgresStatistics({ query: (text) => sql(text) }),
          ],
        },
        limits: LIMITS,
      });
    },
    world,
  ).finally(() => rm(temporary, { recursive: true, force: true }));

  const { stdout } = process;
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, "busy-place.json"), `${JSON.stringify(record, null, 2)}\n`, {
    flag: "wx",
  });
  stdout.write(
    `Busy place on staging: ${record.status}${record.reason ? ` (${record.reason})` : ""}\n`,
  );
  // A curve whose single client committed nothing measured refusals, not the world.
  const measured = (record.curve[0]?.answers?.committed ?? 0) > 0;
  if (record.status !== "passed" || !record.cleanedUp || !measured) process.exitCode = 1;
}

/**
 * Archives the disposable world and revokes every principal, identity link and membership the run
 * made. The journal stays: canonical history is immutable. Refuses a world whose provisioning case
 * is not marked disposable, so it can never touch another world.
 */
async function cleanUp(sql, tenantId, worldId, run) {
  const [archived] = await sql(
    `UPDATE clockgrove.worlds w SET lifecycle_status = 'archived'
      WHERE w.tenant_id = $1 AND w.world_id = $2
        AND EXISTS (SELECT 1 FROM clockgrove_birth.provisioning_cases c
                     WHERE c.tenant_id = w.tenant_id AND c.case_id = 'case-' || w.world_id
                       AND starts_with(c.pack_id, $3))
      RETURNING w.world_id`,
    [tenantId, worldId, DISPOSABLE_PACK_PREFIX],
  );
  const principals = `principal-busy-place-${run}-%`;
  await sql(
    `UPDATE clockgrove.world_memberships SET revoked_at = now()
      WHERE tenant_id = $1 AND world_id = $2 AND principal_id LIKE $3 AND revoked_at IS NULL`,
    [tenantId, worldId, principals],
  );
  await sql(
    `UPDATE clockgrove_management.identity_links SET revoked_at = now()
      WHERE principal_id LIKE $1 AND revoked_at IS NULL`,
    [principals],
  );
  await sql(
    `UPDATE clockgrove_management.principals SET revoked_at = now()
      WHERE principal_id LIKE $1 AND revoked_at IS NULL`,
    [principals],
  );
  // A world provisioning stopped before its world row leaves nothing to archive.
  assert(
    archived ||
      !(
        await sql(`SELECT 1 FROM clockgrove.worlds WHERE tenant_id = $1 AND world_id = $2`, [
          tenantId,
          worldId,
        ])
      ).length,
    "the disposable world was not archived",
  );
}

try {
  await run();
} catch (error) {
  // Assertion messages here name no secret; anything else is withheld.
  console.error(
    `Busy place on staging failed${error instanceof assert.AssertionError ? `: ${error.message}` : ""}`,
  );
  process.exitCode = 1;
}
