// test-tier: 1
// test-seconds: 15
// test-reason: Observe PostgreSQL frontend statements from the running Worker.
// test-claim: Looks, acts and typed words share pack reads across places and worlds until a hash changes or leaves the FIFO. Fresh looks supply assisted choices in the place statement. Typed menus read eligible media once at admission.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { startWorld } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.each([false, true])(
  "shares one installed pack on the wire (multiple places %s)",
  async (many) => {
    const work = await mkdtemp(join(tmpdir(), "pack-reads-"));
    try {
      const worker = bundleLocalWorker(work);
      const trips: RoundTrip[] = [];
      const looks: { packInMemory: boolean; placeInMemory: boolean }[] = [];
      const words = "Listen";
      await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
        const fixture: LocalDatabaseFixture = {
          ...source,
          withLoopbackTransport(operation, options) {
            return source.withLoopbackTransport(async (port) => {
              const proxy = await distantDatabase(port, { delayMs: 0, sent: wire(trips) });
              try {
                return await operation(proxy.port);
              } finally {
                await proxy.close();
              }
            }, options);
          },
        };
        const running = await startWorld(work, worker, true, undefined, {
          time: "either",
          onRuntimeLog: (line) => {
            if (line.includes('"play_call"')) {
              const call = JSON.parse(line);
              if (call.tool === "play_look") looks.push(call);
            }
          },
          database: { fixture, mode: "provision", manualReactions: !many },
          refereeScript: { [words]: act("listen") },
          ...(many && {
            behavior: {
              places: [
                {
                  placeId: "beacon.below",
                  spaces: ["beacon.gallery", "beacon.hall", "beacon.store"],
                },
                { placeId: "beacon.above", spaces: ["beacon.tower"] },
              ],
            },
          }),
        });
        try {
          const { call, world } = running;
          const town = (await call("play_join")).value;
          const look = async (token: string) =>
            (await call("play_look", { token })).value.look.place;
          await look(town.token);
          const reads = () =>
            trips
              .filter(({ statement }) =>
                /pack_artifact_resources|authoring_declarations/u.test(statement),
              )
              .map(({ statement }) => [
                statement.includes("pack_artifact_resources"),
                statement.includes("authoring_declarations"),
              ]);
          const warm = async (token: string, room: string) => {
            const start = trips.length;
            expect((await look(token)).id).toBe(room);
            const joined = trips
              .slice(start)
              .filter(({ statement }) => statement.includes("clockgrove.may_undo("));
            expect(joined).toHaveLength(1);
            expect(joined[0]?.statement).toContain("look_hearing");
            expect(
              trips
                .slice(start)
                .some(
                  ({ statement }) =>
                    statement.includes("shop_quote_salt") && statement.includes("content_hash"),
                ),
            ).toBe(true);
            for (const input of [{ action: { kind: "touch" } }, { words }]) {
              const before = trips.length;
              const { value } = await call("play_act", { token, ...input });
              if ("words" in input) {
                // Only the admission reads uploads. Rechecking a pick uses the live place.
                const menus = trips
                  .slice(before)
                  .filter(({ statement }) =>
                    /FROM\s+clockgrove\.media_items\b[\s\S]*ORDER BY\s+recorded_at\s+DESC/iu.test(
                      statement,
                    ),
                  );
                expect(menus).toHaveLength(1);
                expect(menus[0]!.statement).toContain("AS word_history");
                expect(menus[0]!.statement).toContain(
                  "state.covered_head_sequence::text AS covered",
                );
              }
              expect(value.outcome).toMatchObject({
                status: "committed",
                ...("words" in input && { ruling: { act: { kind: "listen" } } }),
              });
            }
            expect(reads()).toEqual([]);
          };
          trips.length = 0;
          await warm(town.token, "beacon.hall");
          if (many) {
            const go = async (exit: string) =>
              (await call("play_act", { token: town.token, action: { kind: "go", exit } })).value;
            expect((await go("north")).outcome.status).toBe("committed");
            const crossing = await go("up");
            expect(crossing.outcome).toMatchObject({
              status: "committed",
              crossing: { spaceId: "beacon.tower" },
            });
            await expect
              .poll(() =>
                adminSql(
                  source.environment,
                  "SELECT count(*) FROM clockgrove.events WHERE event_type='place.arrived'",
                ),
              )
              .toBe("1");
            await warm(crossing.token, "beacon.tower");
            return;
          }
          const own = (await call("play_start", { token: town.token, key: "other" })).value;
          expect(own.world.worldId).not.toBe(world.scope.worldId);
          expect(
            await adminSql(
              source.environment,
              "SELECT count(*),count(DISTINCT content_hash),count(DISTINCT shop_quote_salt) FROM clockgrove_birth.pack_installations",
            ),
          ).toBe("2|1|2");
          trips.length = 0;
          await warm(own.token, "beacon.hall");

          // Give the disposable town eight distinct editions with observable room names.
          const sql = (query: string) => adminSql(source.environment, query);
          await sql(`INSERT INTO clockgrove_birth.pack_artifacts
             SELECT a.tenant_id,a.pack_id,'edition-'||n,lpad(n::text,64,'0'),engine_compatibility,
 resource_manifest_hash,asset_manifest_hash,migration_set_hash,build_tool_version,stored_at,authoring_declarations
             FROM clockgrove_birth.pack_artifacts a CROSS JOIN generate_series(1,8) n
             WHERE (tenant_id,pack_id,pack_version) IN (SELECT tenant_id,pack_id,pack_version FROM clockgrove_birth.pack_installations WHERE world_id='${world.scope.worldId}');
             INSERT INTO clockgrove_birth.pack_artifact_resources
             SELECT tenant_id,pack_id,'edition-'||n,resource_kind,resource_id,resource_version,path,encode(sha256(bytes),'hex'),bytes
             FROM clockgrove_birth.pack_artifact_resources CROSS JOIN generate_series(1,8) n
             CROSS JOIN LATERAL (SELECT convert_to(replace(convert_from(content,'UTF8'),'Lighthouse hall','Hall '||n),'UTF8') AS bytes) b
             WHERE (tenant_id,pack_id,pack_version) IN (SELECT tenant_id,pack_id,pack_version FROM clockgrove_birth.pack_installations WHERE world_id='${world.scope.worldId}')`);
          const edition = async (n: number, cold: boolean) => {
            await sql(`ALTER TABLE clockgrove_birth.pack_installations DISABLE TRIGGER pack_installations_immutable_rows;
             UPDATE clockgrove_birth.pack_installations SET pack_version='edition-${n}',content_hash=lpad('${n}',64,'0') WHERE world_id='${world.scope.worldId}';
             ALTER TABLE clockgrove_birth.pack_installations ENABLE TRIGGER pack_installations_immutable_rows`);
            trips.length = 0;
            const before = looks.length;
            expect((await look(town.token)).name).toBe(`Hall ${n}`);
            await expect.poll(() => looks.length).toBe(before + 1);
            expect(looks[before]).toMatchObject({ packInMemory: !cold, placeInMemory: false });
            expect(reads()).toEqual(cold ? [[true, true]] : []);
          };
          for (let n = 1; n <= 7; n++) await edition(n, true);
          trips.length = 0;
          expect((await look(own.token)).name).toBe("Lighthouse hall");
          expect(reads()).toEqual([]);
          await edition(8, true);
          await edition(1, false);
          trips.length = 0;
          expect((await look(own.token)).name).toBe("Lighthouse hall");
          expect(reads()).toEqual([[true, true]]);
        } finally {
          await running.close();
        }
      });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  },
);
