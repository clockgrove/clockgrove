// test-tier: 1
// test-seconds: 40
// test-claim: Guest play continues across definition changes, rollback and failed deployment.
// test-reason: Exercises the hosted Worker, its durable issuer and R2 across versions and PostgreSQL databases.
// @ts-expect-error -- repository-local JavaScript helper has no declarations.

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "pg";
import { expect, it, onTestFinished } from "vitest";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as deploy from "../../../scripts/ci/deploy.mjs";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, databaseCreateOptions, psql, psqlQuery, withDisposableDatabase, worldDatabaseSettings } from "../../../scripts/database/lib.mjs";
import { runtimeLogs } from "../../../scripts/database/test-context.mjs";
import { hostedGuestDefinition, literal, provisionHostedWorld } from "../local/hosted-fixture.js";
import { bundleLocalWorker, HOSTED_ENTRY, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { guestTool } from "./guest-world-probe.js";
import { connectionString } from "./world-fixture.js";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(
  require.resolve("wrangler/package.json"),
)("miniflare");

it.each(["rollback", "failed disposable deploy"])(
  "continues the same private world after %s",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "guest-rollback-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const script = await bundleLocalWorker(root, HOSTED_ENTRY);
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { tools, environment } = fixture;
      await applyMigrations(tools, environment);
      const sql = async (query: string) =>
        (await psqlQuery(tools, { ...environment, PGDATABASE: database }, query)).trim();
      let database = environment.PGDATABASE!;
      await fixture.withLoopbackTransport(async (port) => {
        const env = {
          PGPASSWORD: randomBytes(16).toString("hex"),
          ...environment,
          PGPORT: String(port),
        };
        const connection = (role: string) => connectionString(env, database, role);
        const admin = new URL(connection("clockgrove_admin"));
        admin.searchParams.set("options", "-c role=clockgrove_migrator");
        const secret = randomBytes(32).toString("hex");
        const options = (digest: string, origin = "https://rollback.example") =>
          convertV4MiniflareOptions({
            name: "guest-rollback",
            host: "127.0.0.1",
            port: 0,
            rootPath: root,
            modulesRoot: dirname(script),
            modules: true,
            scriptPath: script,
            compatibilityDate: "2026-10-01",
            compatibilityFlags: ["nodejs_compat"],
            resourcePersistencePath: join(root, "storage"),
            cf: false,
            ...runtimeLogs(),
            durableObjects: {
              GUEST_DO: { className: "GuestDO", useSQLite: true },
              WORLD_DO: { className: "WorldDO", useSQLite: true },
              SPACE_DO: { className: "SpaceDO", useSQLite: true },
              ACTOR_AGENT_DO: { className: "ActorAgentDO", useSQLite: true },
            },
            hyperdrives: { HYPERDRIVE: connection("clockgrove_runtime") },
            r2Buckets: ["ASSETS_BUCKET"],
            bindings: deploy.guestVariables(
              {
                RUNTIME_ORIGIN: origin,
                RUNTIME_SIGNING_SECRET: secret,
                PROVIDER_ENVIRONMENT: "local",
                TRUSTED_ISSUERS: "[]",
                MANAGEMENT_DATABASE_URL: connection("clockgrove_management_reader"),
              },
              digest,
            ),
          });
        const worker = new Miniflare(options(""));
        try {
          async function publish(version: string) {
            const pack = join(root, version);
            const source = await buildVisitorWorldSource();
            source.manifest.version = version;
            await editVisitorPolicy(source, (policy) => ({
              ...policy,
              livingOnly: true,
              privateGuests: true,
              sharedGuests: true,
            }));
            await writePack(pack, source);
            admin.pathname = database;
            await provisionHostedWorld(pack, admin.toString());
            await sql(`INSERT INTO clockgrove_birth.world_start_rules (tenant_id, worlds_per_person)
            SELECT tenant_id, 1 FROM clockgrove.tenants ON CONFLICT DO NOTHING`);
            const { bytes, digest } = (await hostedGuestDefinition(pack))!;
            const bucket = await worker.getR2Bucket("ASSETS_BUCKET");
            await bucket.put(deploy.guestDefinitionKey(digest), bytes);
            return digest;
          }
          async function play(name: string, args: Record<string, unknown>) {
            const result = await guestTool((await worker.ready).origin, name, args);
            const value = JSON.parse((result.content as { text: string }[])[0]!.text);
            expect(result.isError, value.error).not.toBe(true);
            return value;
          }
          async function start(version: string) {
            const key = crypto.randomUUID();
            const result = await guestTool((await worker.ready).origin, "play_start", { key });
            const minted = JSON.parse((result.content as { text: string }[])[0]!.text);
            expect(minted.error).toBe("token-needed");
            const started = await play("play_start", { key, token: minted.token, entry: "one" });
            expect(
              await sql(`SELECT pack_version FROM clockgrove_birth.world_birth_states
            JOIN clockgrove_birth.kept_worlds USING (tenant_id,world_id)
            WHERE world_id = ${literal(started.world.worldId)}`),
            ).toBe(version);
            return started;
          }
          const digest = await publish("8.0.0");
          const earlier = options(digest);
          await worker.setOptions(earlier);
          const { token, world, personaId } = await start("8.0.0");
          const instruction = { kind: "wait", perception: "arrival" };
          const act = (action: object) => play("play_act", { token, action });
          expect((await act({ kind: "stand", instruction })).outcome.status).toBe("committed");
          async function resume() {
            const back = await play("play_join", { token, worldId: world.worldId });
            expect(back.world).toEqual(world);
            expect(back.personaId).toBe(personaId);
            expect(back.look.standing).toEqual({ private: true, instruction });
            expect((await act({ kind: "say", text: "I am back." })).outcome.status).toBe(
              "committed",
            );
          }
          if (scenario === "rollback") {
            const shared = await play("play_join", {});
            const town = async () => guestScope((await worker.ready).origin, shared.token);
            const original = await town();
            const look = async (scope: object) =>
              poster((await worker.ready).origin)(
                "/v1/runtime/visitors/state",
                { version: 1, ...scope },
                token,
              );
            expect((await look(world)).status).toBe(200);
            await worker.setOptions(options(digest, "https://other.example"));
            expect((await look(world)).status).toBe(401);
            await worker.setOptions(options(await publish("9.0.0")));
            const fresh = await play("play_join", {});
            const current = await guestScope((await worker.ready).origin, fresh.token);
            expect(current.worldId).not.toBe(original.worldId);
            expect(await town()).toEqual(current);
            await play("play_join", { token: shared.token });
            await play("make_pass", { token: shared.token });
            const other = await start("9.0.0");
            expect((await look(other.world)).status).toBe(403);
            await resume();
            await worker.setOptions(earlier);
            expect(await town()).toEqual(original);
          } else {
            const source = database;
            const destination = source + "_restore";
            await psql(
              tools,
              environment,
              `CREATE DATABASE ${destination} ${databaseCreateOptions}; ${worldDatabaseSettings(destination)}`,
            );
            try {
              // biome-ignore format: @ts-expect-error covers only the next line.
              // @ts-expect-error -- repository-local JavaScript helper.
              const {prepareDatabase,withReleaseLock}=await import("../../../scripts/ci/database-release.mjs");
              const migrationEnv = { ...environment, PGDATABASE: destination };
              const result = { phases: [] };
              const phase = (name: string, command: string, args: string[], opts: object) =>
                deploy.recordDeploymentPhase(result, {}, name, command, args, opts);
              // The serving DB may be the secondary after an earlier switch.
              const primary = new URL(admin);
              primary.pathname = destination;
              type ReleaseLock = {
                fenceCandidate(name: string): Promise<unknown>;
                freeze(name: string): Promise<void>;
                verify(): Promise<void>;
                retireSource(): Promise<void>;
                markRetired(): Promise<void>;
                resumeSource(source?: string): Promise<void>;
              };
              const prepare = (change: string, freeze?: ReleaseLock["freeze"]) =>
                prepareDatabase({
                  source,
                  destination,
                  change,
                  phase,
                  work: root,
                  migrationEnv,
                  freeze,
                });
              const stale = new Client({ connectionString: connection("clockgrove_admin") });
              const candidate = new Client({ connectionString: primary.toString() });
              await candidate.connect();
              await stale.connect();
              try {
                const pid = (await stale.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
                const write = "UPDATE clockgrove_birth.world_start_rules SET worlds_per_person = 2";
                // A hosted database ends sessions left idle in a transaction; a slow step must not.
                const idleLimit = async (change: string) => {
                  for (const name of [source, destination])
                    await stale.query(
                      `ALTER DATABASE "${name}" ${change.replace("limit", "idle_in_transaction_session_timeout")}`,
                    );
                };
                await idleLimit("SET limit = '50ms'");
                // End the publishing session after the fence commits, before the switch.
                await withReleaseLock(primary.toString(), async (lock: ReleaseLock) => {
                  await lock.freeze(source);
                  await idleLimit("RESET limit");
                  await stale.query("SELECT pg_sleep(0.2)");
                  await lock.verify();
                  await lock.retireSource();
                  await expect(stale.query(write)).rejects.toMatchObject({ code: "25006" });
                });
                expect((await stale.query(write)).rowCount).toBe(1);
                await resume();
                // A reader can block DROP even though the upgrade allowed reads.
                await stale.query("BEGIN; SELECT * FROM clockgrove_birth.world_start_rules");
                const retries: string[] = [];
                const recover = (report: (message: string) => Promise<void>) =>
                  withReleaseLock(
                    primary.toString(),
                    (lock: ReleaseLock) => lock.resumeSource(source),
                    report,
                  );
                await expect(
                  recover(async (message) => {
                    retries.push(message);
                  }),
                ).rejects.toThrow(`write fence may remain on database ${source} after 3 attempts`);
                expect(retries).toEqual([
                  `retrying write fence removal on database ${source} after attempt 1`,
                  `retrying write fence removal on database ${source} after attempt 2`,
                ]);
                expect((await stale.query(write)).rowCount).toBe(1);
                await recover(async (message) => {
                  expect(message).toBe(retries[0]);
                  await stale.query("ROLLBACK");
                });
                expect((await stale.query(write)).rowCount).toBe(1);
                await withReleaseLock(primary.toString(), async (lock: ReleaseLock) => {
                  await prepare("upgrade", lock.freeze);
                  await lock.verify();
                  expect(
                    (
                      await psqlQuery(
                        tools,
                        migrationEnv,
                        `SELECT pack_version FROM clockgrove_birth.world_birth_states WHERE world_id = ${literal(world.worldId)}`,
                      )
                    ).trim(),
                  ).toBe("8.0.0");
                  const queued = stale.query(write).catch((error: Error) => error);
                  await expect
                    .poll(() => sql(`SELECT cardinality(pg_blocking_pids(${pid}))`))
                    .toBe("1");
                  await deploy.activateRelease(
                    { version: "earlier" },
                    async () => {
                      expect(await sql(`SELECT cardinality(pg_blocking_pids(${pid}))`)).toBe("0");
                      await expect(candidate.query(write)).rejects.toMatchObject({ code: "25006" });
                      await expect(queued).resolves.toMatchObject({ code: "25006" });
                    },
                    async () => {},
                    lock,
                    destination,
                  );
                });
                await expect(stale.query(write)).rejects.toMatchObject({ code: "25006" });
                await psql(tools, migrationEnv, write);
                // A manual rollback selects the retired slot again.
                await withReleaseLock(primary.toString(), (lock: ReleaseLock) =>
                  lock.resumeSource(source),
                );
                expect((await stale.query(write)).rowCount).toBe(1);
                // A repeat with no schema change or fence is harmless.
                await withReleaseLock(primary.toString(), (lock: ReleaseLock) =>
                  lock.resumeSource(source),
                );
                await withReleaseLock(
                  primary.toString(),
                  async (lock: { freeze(name: string): Promise<void> }) => {
                    await lock.freeze(source);
                    // Activation aborts without retiring the source.
                  },
                );
                expect((await stale.query(write)).rowCount).toBe(1);
                // Simulate runner loss after the candidate has taken traffic.
                await withReleaseLock(primary.toString(), async (lock: ReleaseLock) => {
                  await lock.fenceCandidate(destination);
                  await expect(candidate.query(write)).rejects.toMatchObject({ code: "25006" });
                });
                expect((await candidate.query(write)).rowCount).toBe(1);
                await withReleaseLock(primary.toString(), (lock: ReleaseLock) =>
                  lock.resumeSource(destination),
                );
                await expect(
                  withReleaseLock(primary.toString(), (lock: ReleaseLock) =>
                    deploy.activateRelease(
                      { version: "earlier" },
                      async () => {
                        throw new Error("routing");
                      },
                      async () => {
                        throw new Error("restore");
                      },
                      lock,
                      destination,
                    ),
                  ),
                ).rejects.toThrow("Worker restore uncertain");
                expect((await candidate.query(write)).rowCount).toBe(1);
                await withReleaseLock(primary.toString(), (lock: ReleaseLock) =>
                  lock.resumeSource(destination),
                );
                for (const failure of ["commit response", "routing"]) {
                  await withReleaseLock(primary.toString(), async (lock: ReleaseLock) => {
                    await lock.freeze(source);
                    let restored = false;
                    await expect(
                      deploy.activateRelease(
                        { version: "earlier" },
                        async () => {
                          await expect(candidate.query(write)).rejects.toMatchObject({
                            code: "25006",
                          });
                          throw new Error("routing");
                        },
                        async () => {
                          await expect(stale.query(write)).rejects.toMatchObject({ code: "25006" });
                          restored = true;
                        },
                        {
                          ...lock,
                          async retireSource() {
                            await lock.retireSource();
                            if (failure === "commit response") throw new Error(failure);
                          },
                        },
                        failure === "routing" ? destination : undefined,
                      ),
                    ).rejects.toThrow(failure);
                    expect(restored).toBe(failure === "routing");
                    expect((await stale.query(write)).rowCount).toBe(1);
                  });
                }
                await expect(candidate.query(write)).rejects.toMatchObject({ code: "25006" });
              } finally {
                await candidate.end();
                await stale.end();
              }
              await sql("COMMENT ON SCHEMA clockgrove IS 'clockgrove baseline sha256:earlier'");
              const change = await deploy.checkProvisioningCase({
                connectionString: admin.toString(),
                pack: await deploy.assertProvisionableWorld(join(root, "8.0.0")),
                config: { disposableData: true },
                target: "development",
              });
              expect(change).toBe("recreate");
              await withReleaseLock(primary.toString(), async (lock: unknown) => {
                await prepare(change);
                await applyMigrations(tools, migrationEnv);
                database = destination;
                const next = options(await publish("9.0.0"));
                // Prove the new definition can start a game before testing its publication fence.
                await worker.setOptions(next);
                await start("9.0.0");
                await worker.setOptions(earlier);
                await expect(
                  deploy.activateRelease(
                    { version: "earlier" },
                    async () => {
                      await worker.setOptions(next);
                      const writer = new Client({ connectionString: primary.toString() });
                      await writer.connect();
                      try {
                        await expect(
                          writer.query(
                            "UPDATE clockgrove_birth.world_start_rules SET worlds_per_person = 2",
                          ),
                        ).rejects.toMatchObject({ code: "25006" });
                      } finally {
                        await writer.end();
                      }
                      await phase("routing", "node", ["-e", "process.exit(1)"], {});
                    },
                    async (version: string) => {
                      expect(version).toBe("earlier");
                      await worker.setOptions(earlier);
                    },
                    lock,
                    destination,
                  ),
                ).rejects.toThrow("routing");
              });
              database = source;
            } finally {
              await psql(tools, environment, `DROP DATABASE ${destination} WITH (FORCE)`);
            }
          }
          await start("8.0.0");
          await resume();
        } finally {
          await worker.dispose();
        }
      });
    });
  },
);
