// `pnpm run qualify:busy-place:staging --out <directory>`: the busy-place measurement
// (./busy-place.mjs) against a disposable world on staging, run by Qualification's dispatch-only
// `hosted` job (`hosted: qualify:busy-place:staging`) with the staging environment's approval and
// secrets (docs/runbooks/runtime.md, "Deployed busy place"). It provisions its own world, a copy of
// the fixture pack under a pack id marked disposable, and links a pool of client principals to it
// through the migration role, with the environment's test owner as the world's owner, whose
// placement route (`/v1/runtime/qualification/busy-place/placement`) reports where the world's owner
// runs; the measurement reads the mark back before any act, and archives the world and revokes the
// links and memberships at the end, after checking the mark again. It writes `busy-place.json` under --out
// and exits 0 only when the measurement passed and its world was cleaned up. Every database client
// is bounded by `READING_MS`, and once the report is written the process ends with the run's code,
// closing any client still open without waiting for its query.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
/** The longest a database connection or query may take: the time one reading is allowed. */
export const READING_MS = REQUEST_TIMEOUT_MS;
/** Database clients not yet closed, which the ending closes without waiting. */
const open = new Set();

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
export async function withClient(connectionString, operation) {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: READING_MS,
    query_timeout: READING_MS,
    statement_timeout: READING_MS,
  });
  client.on("error", () => {}); // Never print connection parameters on a disconnect.
  open.add(client);
  try {
    await client.connect();
    return await operation(client);
  } finally {
    await client.end().catch(() => {});
    open.delete(client);
  }
}

/**
 * The run's ending: writes `record` as `busy-place.json` under `out` when there is one, closes every
 * database client still open without waiting for its queries, and ends the process with the run's
 * exit code, whatever sockets or timers are still open.
 */
export async function endRun(out, record) {
  let code = 1;
  try {
    if (record) {
      await mkdir(out, { recursive: true });
      await writeFile(path.join(out, "busy-place.json"), `${JSON.stringify(record, null, 2)}\n`, {
        flag: "wx",
      });
      process.stdout.write(
        `Busy place on staging: ${record.status}${record.reason ? ` (${record.reason})` : ""}\n`,
      );
      // A curve whose single client committed nothing measured refusals, not the world.
      const measured = (record.curve?.[0]?.answers?.committed ?? 0) > 0;
      if (record.status === "passed" && record.cleanedUp && measured) code = 0;
    }
  } catch {
    console.error("Busy place on staging failed: the report could not be written");
  } finally {
    for (const client of open) client.end().catch(() => {});
    process.exit(code);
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
  // The command envelope's scope: exactly the four public fields, as worldScope() selects them.
  const { tenantId, worldId, timelineId } = birth.world;
  const scope = { tenantId, worldId, timelineId, spaceId: firstSpace };
  const { testOwner } = config.authentication;
  const issuer = config.authentication.trustedIssuers.find(
    (entry) => entry.issuer === testOwner.issuer,
  );
  const origin = `https://${config.domains.runtime}`;
  const principal = (client) => `principal-busy-place-${run}-${client % POOL}`;
  const subject = (client) => `busy-place-${run}-${client % POOL}`;

  const record = await withEnvironmentDatabase(
    "staging",
    async (connectionString) => {
      const sql = (text, values) =>
        withClient(connectionString, async (client) => (await client.query(text, values)).rows);
      const account = config.safeIds.cloudflareAccountId;
      const token_ = env.CLOUDFLARE_API_TOKEN;
      const neon = neonConsumption({
        key: env.NEON_API_KEY,
        project: config.resources.database.project,
      });
      // From here every failure cleans up: the measurement does once it is called.
      let lane;
      try {
        lane = runtimePoints({
          token: token_,
          account,
          dataset: config.resources.analytics,
          worldId,
        });
        assert.equal(
          await provisionHostedWorld(pack, connectionString, testOwner, "staging", {
            timeoutMs: READING_MS,
          }),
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
        await cleanUp(connectionString, tenantId, worldId, run).catch(() => {});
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

      // Where the world's owner runs, as it observes itself (the egress colo of its SpaceDO), and how
      // far it measures itself from the database.
      const ownerPlacement = async () => {
        const { token: bearer } = await mintTestOwnerToken(
          issuer,
          testOwner.subject,
          env.TRUSTED_ISSUER_KEYS,
          60,
        );
        const response = await fetch(
          new URL("/v1/runtime/qualification/busy-place/placement", origin),
          {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
            body: JSON.stringify(scope),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        if (!response.ok) return { leftOut: `HTTP ${response.status}` };
        const { colo, locationHint, databaseRoundTripMs } = await response.json();
        return /^[A-Z]{3}$/u.test(colo)
          ? { colo, locationHint, databaseRoundTripMs }
          : { leftOut: "no colo observed" };
      };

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
            owner: {
              requestedHint: durableObjectLocationHint(config.resources.database.region),
              ...(await ownerPlacement().catch((error) => ({ leftOut: error.message }))),
            },
            database: {
              region: config.resources.database.region,
              reported: await neon.region().catch((error) => `left out: ${error.message}`),
            },
          }),
          // An unauthenticated command reaches the Worker and is refused before any owner.
          probe: () => post({}),
          act: async (client) => {
            const bearer = await token(client);
            try {
              return await post(command(client, sequence++), bearer);
            } catch (error) {
              if (error?.name === "TimeoutError") return {};
              throw error;
            }
          },
          cleanUp: () => cleanUp(connectionString, tenantId, worldId, run),
        },
        meters: {
          lane,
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
  return { out, record };
}

/**
 * Archives the disposable world and revokes the test owner's memberships in it and every principal,
 * identity link and membership the run made, in one transaction. The journal stays: canonical
 * history is immutable. It reads the world's provisioning case first and changes nothing unless the
 * case is marked disposable or the world was never born, so it can never touch another world; it
 * runs after any failure, a failed read of the mark included.
 */
async function cleanUp(connectionString, tenantId, worldId, run) {
  const principals = `principal-busy-place-${run}-%`;
  await withClient(connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      const {
        rows: [checked],
      } = await client.query(
        `SELECT (SELECT pack_id FROM clockgrove_birth.provisioning_cases
                  WHERE tenant_id = $1 AND case_id = 'case-' || $2::text) AS pack_id,
                EXISTS (SELECT 1 FROM clockgrove.worlds
                         WHERE tenant_id = $1 AND world_id = $2) AS born`,
        [tenantId, worldId],
      );
      const marked =
        typeof checked?.pack_id === "string" && checked.pack_id.startsWith(DISPOSABLE_PACK_PREFIX);
      assert(
        marked || (checked?.pack_id == null && checked?.born === false),
        "refused to clean up a world not marked disposable",
      );
      if (marked) {
        await client.query(
          `UPDATE clockgrove.worlds SET lifecycle_status = 'archived'
            WHERE tenant_id = $1 AND world_id = $2`,
          [tenantId, worldId],
        );
        await client.query(
          `UPDATE clockgrove.world_memberships SET revoked_at = now()
            WHERE tenant_id = $1 AND world_id = $2 AND revoked_at IS NULL
              AND (principal_id LIKE $3 OR principal_id = $4)`,
          [tenantId, worldId, principals, "principal-test-owner"],
        );
      }
      // The run's own principals, named by its run id, whichever step it stopped at.
      await client.query(
        `UPDATE clockgrove_management.identity_links SET revoked_at = now()
          WHERE principal_id LIKE $1 AND revoked_at IS NULL`,
        [principals],
      );
      await client.query(
        `UPDATE clockgrove_management.principals SET revoked_at = now()
          WHERE principal_id LIKE $1 AND revoked_at IS NULL`,
        [principals],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let ended = {};
  try {
    ended = await run();
  } catch (error) {
    // Assertion messages here name no secret; anything else is withheld.
    console.error(
      `Busy place on staging failed${error instanceof assert.AssertionError ? `: ${error.message}` : ""}`,
    );
  }
  await endRun(ended.out, ended.record);
}
