import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { deployDatabase, recordDeploymentPhase } from "../../../scripts/ci/deploy.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { restrictedRoleKeys } from "../../../scripts/database/deployment-roles.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as releases from "../../../scripts/database/verify-releases.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { ownedSubprocess } from "../../../scripts/lib/subprocess.mjs";
import {
  bundleLocalWorker,
  type LocalDatabaseFixture,
  type LocalWorldReady,
  runLocalWorld,
} from "../local/world.js";
import { call } from "./private-game-http.js";
import { decodeStored, rowsRelease, storedState } from "./stored-state.js";

database.needsOwnDatabaseServer("installs a released schema and enables the deploy migrator login");

async function post(
  { origin, scope, player }: LocalWorldReady,
  route: string,
  body: object = { version: 1, ...scope },
) {
  const response = await fetch(new URL(`/v1/runtime/${route}`, origin), {
    method: "POST",
    headers: { authorization: `Bearer ${player.credential}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return JSON.parse(await response.text());
}

async function snapshot(world: LocalWorldReady, ids: string[]) {
  const games = [];
  for (const id of ids) {
    const read = (suffix: string) => call(world.origin, `/${id}${suffix}`, world.player.credential);
    games.push({ current: await read(""), journal: await read("/journal") });
  }
  return {
    games,
    feed: (await post(world, "world-status")).feed,
    summary: await post(world, "away-summary"),
  };
}

/** What the rows release split into rows (issue 1964): each state's document, hashes and rows. */
const STORED = `SELECT jsonb_agg(jsonb_build_array(partition_id, ${storedState()}, document_version,
  document_hash, state_hash) ORDER BY partition_id) FROM clockgrove.partition_states`;

/**
 * Every row of a provisioned database, with its states as stored before the rows release. The current
 * Worker keeps a world in rows, so it cannot itself play on the schema before them.
 */
async function rowsBeforeSplit({ tools, environment }: LocalDatabaseFixture): Promise<string> {
  const query = (sql: string) => database.psqlQuery(tools, environment, sql, { viaStdin: true });
  await query(`ALTER TABLE clockgrove.partition_states
    DROP CONSTRAINT partition_states_document_version_check`);
  for (const [partitionId, stored] of JSON.parse(await query(STORED)) as [string, unknown][]) {
    const whole = { kind: "clockgrove.partition-state", version: 2, ...decodeStored(stored) };
    const document = JSON.stringify(encodeCanonicalNode(whole)).replaceAll("'", "''");
    await query(`UPDATE clockgrove.partition_states SET document_version = 2,
      document = '${document}', document_hash = '${sha256Hex(canonicalBytes(whole))}'
      WHERE partition_id = '${partitionId}'`);
  }
  const dump = await ownedSubprocess(
    (tools as unknown as { pg_dump: string }).pg_dump,
    [
      "--data-only",
      "--exclude-schema=clockgrove_release",
      "--exclude-table=*.partition_state_rows",
    ],
    { env: environment },
  );
  expect(dump.status, dump.stderr).toBe(0);
  return `SET session_replication_role = replica;\n${dump.stdout}`;
}

it("preserves signed-in games, journal entries and the player's read cursor across a deploy upgrade", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "upgrade-world-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = await bundleLocalWorker(directory);
  const pack = path.resolve(import.meta.dirname, "../../../worlds/fixture");
  const serve = async <T>(
    fixture: LocalDatabaseFixture,
    mode: "provision" | "resume",
    play: (world: LocalWorldReady) => Promise<T>,
  ) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode },
        workerScript,
        pack,
        privateGameDirectory: path.join(directory, "games"),
        port: 0,
        sessionMs: 5 * 60_000,
      },
      ready.resolve,
      stop.promise,
      "",
    );
    try {
      return await play(
        await Promise.race([
          ready.promise,
          running.then(() => {
            throw new Error("Stopped before ready");
          }),
        ]),
      );
    } finally {
      stop.resolve();
      await running;
    }
  };
  const provision = (fixture: LocalDatabaseFixture) =>
    serve(fixture, "provision", async (world) => {
      const { scope, origin, player } = world;
      const start = async () => (await call(origin, "", player.credential, {})).answer.gameId;
      const ids = [await start(), await start()];
      expect(ids[0]).not.toBe(ids[1]);
      await call(origin, `/${ids[0]}/act`, player.credential, { kind: "move", exit: "north" });
      const commandId = "upgrade-rain";
      const result = await post(world, "commands", {
        schemaVersion: 1,
        ...scope,
        routingEpoch: "1",
        authorityEpoch: "1",
        command: encodeCanonicalNode({
          schemaVersion: 1,
          commandId,
          type: "world.weather.set",
          target: {
            version: 1,
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            timelineId: scope.timelineId,
            kind: "world",
            id: scope.worldId,
          },
          expected: {},
          issuedAt: "2026-12-01T00:00:00.000Z",
          context: { version: 1, correlationId: commandId, requestId: commandId },
          attribution: { effectiveActorId: player.principalId, causalRootActionId: commandId },
          payload: { schemaVersion: 2, rainIntensity: 1000 },
        }),
      });
      expect(decodeCanonicalNode(result)).toMatchObject({ outcome: "committed" });
      const readThroughEventId = `${commandId}:event:2`;
      expect((await post(world, "away-summary")).readThroughEventId).toBe(readThroughEventId);
      await post(world, "away-summary/read", { version: 1, ...scope, readThroughEventId });
      const before = await snapshot(world, ids);
      expect(before.summary.items).toEqual([]);
      expect(before.feed).toMatchObject([
        { sourceEventIds: [readThroughEventId], text: "It is raining." },
      ]);
      expect(before.games[0]?.journal.journal.length).toBeGreaterThan(1);
      expect(before.games[0]?.current.turn).toBe(1);
      return { ids, before };
    });
  const { stamp: current, upgrades } = await database.schemaBaseline();
  // Only the upgrade that records names follows the rows release, so this deploy crosses both. A
  // later upgrade may change the tables `rowsBeforeSplit` dumps: the journey then starts from `main`.
  const splits = upgrades.length === 1;
  let earlier:
    | { played: Awaited<ReturnType<typeof provision>>; stored: string; rows: string }
    | undefined;
  if (splits)
    await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { tools, environment } = fixture;
      await database.applyMigrations(tools, environment);
      const played = await provision(fixture);
      const stored = await database.psqlQuery(tools, environment, STORED);
      earlier = { played, stored, rows: await rowsBeforeSplit(fixture) };
    });
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { tools, environment } = fixture;
    if (splits) await releases.installReleasedSchema(tools, environment, rowsRelease().version - 1);
    else await releases.installSchemaAt(tools, environment, releases.upgradeStarts()[0]);
    const query = async (sql: string) => (await database.psqlQuery(tools, environment, sql)).trim();
    const stamp = () => query("SELECT obj_description('clockgrove'::regnamespace, 'pg_namespace')");
    if (splits) expect(await stamp()).not.toBe(current);
    if (earlier) await database.psql(tools, environment, earlier.rows);
    const { ids, before } = earlier?.played ?? (await provision(fixture));
    const migrator = randomBytes(32).toString("hex");
    // The local cluster's admin created the roles that a hosted migrator administers.
    await database.psql(
      tools,
      environment,
      `ALTER ROLE clockgrove_migrator LOGIN CREATEROLE
      PASSWORD '${database.scramVerifier(migrator)}';
      GRANT clockgrove_runtime, clockgrove_support, clockgrove_backup, clockgrove_management_reader,
        clockgrove_world_reader, clockgrove_guest_admission, clockgrove_mcp_secrets
        TO clockgrove_migrator WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`,
    );
    await fixture.withLoopbackTransport(async (port) => {
      // The local Worker uses the fixture's shared password for its TCP connections.
      const rolePasswords = Object.fromEntries(
        restrictedRoleKeys.map((key: string) => [
          key,
          environment.PGPASSWORD ?? randomBytes(32).toString("hex"),
        ]),
      );
      const url = (role: string, password: string) => {
        const connection = new URL(`postgresql://127.0.0.1:${port}/${environment.PGDATABASE}`);
        connection.username = `clockgrove_${role}`;
        connection.password = password;
        return connection.toString();
      };
      const outcome = await deployDatabase({
        phase: recordDeploymentPhase.bind(null, { phases: [] }, {}),
        log: console.log,
        config: {
          resources: { database: { database: environment.PGDATABASE } },
          authentication: {},
        },
        target: "development",
        world: { directory: pack },
        fixture: false,
        connections: {
          MIGRATION_DATABASE_URL: url("migrator", migrator),
          DATABASE_URL: url("runtime", rolePasswords.runtime),
          MANAGEMENT_DATABASE_URL: url("management_reader", rolePasswords.management),
          WORLD_AUTHORIZATION_DATABASE_URL: url("world_reader", rolePasswords.worldAuthorization),
          GUEST_ADMISSION_DATABASE_URL: url("guest_admission", rolePasswords.guestAdmission),
        },
        rolePasswords,
        migrationEnv: { ...environment, PGUSER: "clockgrove_migrator", PGPASSWORD: migrator },
      });
      expect(outcome).toBe("present");
    });
    expect(await stamp()).toBe(current);
    // Each world came back from its one document as the rows and hashes it was provisioned with.
    if (earlier) expect(await database.psqlQuery(tools, environment, STORED)).toBe(earlier.stored);
    expect(await serve(fixture, "resume", (world) => snapshot(world, ids))).toEqual(before);
  });
});
