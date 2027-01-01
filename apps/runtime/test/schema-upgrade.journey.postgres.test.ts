// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 17
// test-claim: A signed-in player reads the same journal and personal
//   cursor after a deploy upgrades a populated database and preserves guest places.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import {
  deployDatabase,
  recordDeploymentPhase,
  retireGuestLogin,
} from "../../../scripts/ci/deploy.mjs";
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

async function snapshot(world: LocalWorldReady) {
  return {
    feed: (await post(world, "world-status")).feed,
    summary: await post(world, "away-summary"),
  };
}

it("preserves journal entries and the player's read cursor across a deploy upgrade", async ({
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
        guestDirectory: path.join(directory, "games"),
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
      const { scope, player } = world;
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
      const before = await snapshot(world);
      expect(before.summary.items).toEqual([]);
      expect(before.feed).toMatchObject([
        { sourceEventIds: [readThroughEventId], text: "It is raining." },
      ]);
      return { before };
    });
  const { stamp: current, upgrades } = await database.schemaBaseline();
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { tools, environment } = fixture;
    // The newest `main` that lacks an upgrade of this checkout.
    await releases.installSchemaAt(tools, environment, releases.upgradeStarts()[0]);
    const query = async (sql: string) => (await database.psqlQuery(tools, environment, sql)).trim();
    const stamp = () => query("SELECT obj_description('clockgrove'::regnamespace, 'pg_namespace')");
    const held = (await query("SELECT name FROM clockgrove_release.named_upgrades")).split("\n");
    const changes = (change: RegExp) =>
      (upgrades as [string, string | Buffer][])
        .filter(([name]) => !held.includes(name))
        .flatMap(([, sql]) => [...String(sql).matchAll(change)]);
    const tables = (change: RegExp) => changes(change).map(([, table]) => table!);
    const added = tables(/^CREATE TABLE (clockgrove\w*\.\w+)/gmu);
    const widened = tables(/^ALTER TABLE (clockgrove\w*\.\w+) ADD COLUMN/gmu);
    const renamed = changes(/^ALTER TABLE (clockgrove\w*)\.(\w+) RENAME TO (\w+);/gmu);
    // This Worker cannot play without a table or caller function its own upgrade adds. The world is then played on
    // this checkout's schema, and every row the older schema has a table for is copied into it.
    const callerMissing = changes(/^CREATE FUNCTION (clockgrove\.check_caller)\(/gimu).length > 0;
    const { before } = await (added.length === 0 && !callerMissing
      ? provision(fixture)
      : database.withDisposableDatabase(async (played: LocalDatabaseFixture) => {
          await database.applyMigrations(played.tools, played.environment);
          const result = await provision(played);
          // One with a new column and no rows has nothing to copy; with rows, the copy fails.
          const empty: string[] = [];
          for (const table of new Set(widened.filter((name) => !added.includes(name))))
            if (
              (
                await database.psqlQuery(
                  played.tools,
                  played.environment,
                  `SELECT count(*) FROM ${table}`,
                )
              ).trim() === "0"
            )
              empty.push(table);
          const dump = await ownedSubprocess(
            (played.tools as unknown as { pg_dump: string }).pg_dump,
            [
              "--data-only",
              // An older schema fills its own lists, such as the event types.
              "--column-inserts",
              "--on-conflict-do-nothing",
              "--exclude-schema=clockgrove_release",
              // Each schema installs its own event registries. Copy only the played data.
              "--exclude-table-data=clockgrove.cognitive_event_types",
              "--exclude-table-data=clockgrove.event_type_uses",
              ...[...added, ...empty].map((table) => `--exclude-table=${table}`),
            ],
            { env: played.environment },
          );
          expect(dump.status, dump.stderr).toBe(0);
          // A table that has another name by now is copied into the one the older schema has.
          const rows = renamed.reduce(
            (sql, [, schema, before, after]) =>
              sql.replaceAll(
                `\nINSERT INTO ${schema}.${after} (`,
                `\nINSERT INTO ${schema}.${before} (`,
              ),
            dump.stdout as string,
          );
          await database.psql(
            tools,
            environment,
            `SET session_replication_role = replica;\n${rows}`,
          );
          return result;
        }));
    // Exercise the prior login and a populated place through the hosted deployment path.
    await database.psql(
      tools,
      environment,
      `
      ALTER ROLE clockgrove_guest_admission LOGIN PASSWORD '${database.scramVerifier(randomBytes(32).toString("hex"))}';
      INSERT INTO clockgrove_management.guest_places
      SELECT tenant_id, world_id, timeline_id, 'guest:upgrade', 123
      FROM clockgrove.timelines WHERE kind='live' LIMIT 1`,
    );
    const place = () =>
      query(`SELECT row_to_json(p) FROM clockgrove_management.guest_places p
      WHERE principal_id='guest:upgrade'`);
    const original = await place();
    expect(original).toContain('"last_seen":123');
    const migrator = randomBytes(32).toString("hex");
    // The local cluster's admin created the roles that a hosted migrator administers.
    await database.psql(
      tools,
      environment,
      `ALTER ROLE clockgrove_migrator LOGIN CREATEROLE
      PASSWORD '${database.scramVerifier(migrator)}';
      GRANT clockgrove_runtime, clockgrove_support, clockgrove_backup, clockgrove_management_reader,
        clockgrove_guest_admission, clockgrove_mcp_secrets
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
      const phase = recordDeploymentPhase.bind(null, { phases: [] }, {});
      const migrationEnv = { ...environment, PGUSER: "clockgrove_migrator", PGPASSWORD: migrator };
      const outcome = await deployDatabase({
        phase,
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
        },
        rolePasswords,
        migrationEnv,
      });
      expect(outcome).toBe("present");
      // The candidate has migrated, but the serving Worker still needs its original login.
      expect(
        await query(`SELECT rolcanlogin, rolpassword IS NOT NULL
        FROM pg_authid WHERE rolname='clockgrove_guest_admission'`),
      ).toBe("t|t");
      await retireGuestLogin(phase, migrationEnv);
    });
    expect(await place()).toBe(original);
    expect(
      await query(`SELECT rolcanlogin, rolpassword IS NOT NULL,
      has_function_privilege(oid,'clockgrove_management.admit_world_guest(text,text,text,text,text)','EXECUTE')
      FROM pg_authid WHERE rolname='clockgrove_guest_admission'`),
    ).toBe("f|f|f");
    expect(await stamp()).toBe(current);
    expect(await query("SELECT name FROM clockgrove_release.named_upgrades ORDER BY name")).toBe(
      upgrades.map(([name]: [string]) => name).join("\n"),
    );
    expect(await serve(fixture, "resume", (world) => snapshot(world))).toEqual(before);
  });
});
