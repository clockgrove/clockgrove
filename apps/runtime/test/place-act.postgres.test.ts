// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: A warm owner saves an act and reads its look in two PostgreSQL executions across layouts and replays the same key in one.
//   An addressed line returns the voice at save and cannot follow the speaker into another room.
//   Concurrent players share a save, overdue steps share another, refusals explain themselves,
//   waiting moves appear immediately and a stale or failed save never publishes a speculative move.

import { decodeClockCommand, executeWorldCommand } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlPlaceJournal, PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { KeptLooks } from "../src/kept-looks.js";
import { WaitingActs } from "../src/waiting-acts.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { advanceCommand, commandRequest, withClient } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.each(["two-players", "places", "places-rounds"] as const)(
  "counts a warm act in %s",
  async (variant) => {
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { sql, submit, target, route, identity, authorization, provisioned } =
        await visitorFixture(fixture, variant, undefined, false, async (source) => {
          const path = "policies/visitors.json";
          const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
          await putResource(source, "policies", path, { ...visitors, actLengths: { move: 60000 } });
        });
      const { tenantId, worldId, timelineId } = target;
      const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
      const context = constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "act",
        requestId: "act",
        codeVersion: "test",
        protocolVersion: 1,
      });
      const other = {
        principalId: decodeOpaqueId("alice", "PrincipalId"),
        worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
        personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
      };
      await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','alice');
 INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
 FROM clockgrove.world_memberships WHERE principal_id='reader'`);
      const alice = constructTrustedExecutionContext({ ...context, ...other });
      expect((await submit("join")).outcome).toBe("committed");
      expect((await submit("other", undefined, null, other)).outcome).toBe("committed");
      await fixture.withLoopbackTransport(async (port) => {
        const executions: RoundTrip[] = [];
        const proxy = await distantDatabase(port, {
          delayMs: 0,
          sent: wire([], undefined, executions),
        });
        try {
          await withClient(
            {
              ...fixture.environment,
              PGPORT: String(proxy.port),
              PGPASSWORD: fixture.environment.PGPASSWORD ?? ["local", "fixture"].join("-"),
            },
            async (raw) => {
              const owner = new PostgreSqlCommandOwner(raw);
              const generation = await owner.claimClockOwner(
                scope,
                "owner",
                await owner.clockOwnerGeneration(scope),
              );
              let wall = 1700000000000n;
              const now = () => wall;
              for (const [type, payload] of [
                [
                  "SetClockPolicy",
                  {
                    schemaVersion: 1,
                    simulationMillisecondsPerWallMillisecond: 1,
                    catchUpCapMs: 86400000n,
                  },
                ],
                ["ResumeWorld", { schemaVersion: 1 }],
              ] as const)
                await executeWorldCommand(
                  {
                    ...commandRequest(provisioned, {
                      ...advanceCommand(provisioned.world, type, 0n, null),
                      type,
                      payload,
                    }),
                    clockCommand: decodeClockCommand(type, payload),
                    trustedWallTime: now,
                  },
                  {
                    journal: new PostgreSqlWorldCommandJournal(raw),
                    behavior: provisioned.behavior,
                  },
                );
              let fail = false;
              const journal = new PostgreSqlPlaceJournal(raw, {
                ownerGeneration: generation,
                testHooks: { failBeforeCommit: () => fail },
              });
              const looks = new KeptLooks(() => journal);
              const waiting = new WaitingActs({
                now,
                store: async (scope, work) => work(await owner.waitingActs(scope, journal)),
                clock: async (scope) => journal.clockFacts(scope),
                submit: (input, who, line) =>
                  owner.submit(input, who, now, generation, { journal, looks }, line),
                stored: (input, who) => owner.stored(input, who.principalId),
                arm: async () => {},
                retain: () => {},
                remember: async () => {
                  throw Error("unexpected settlement");
                },
                takesActs: async () => {
                  throw Error("unexpected turn");
                },
              });
              const send = (key: string, exit?: string, who = context, actorId?: string) =>
                waiting.take(
                  {
                    scope,
                    ...(actorId && { guestSpeech: true as const }),
                    epochs: { routingEpoch: 0n, authorityEpoch: 0n },
                    command: {
                      ...advanceCommand(provisioned.world, key, 0n, null),
                      type: exit ? "visitor.move" : "visitor.say",
                      payload: {
                        schemaVersion: 1,
                        ...(exit ? { exit } : { text: key, ...(actorId && { actorId }) }),
                      },
                    },
                  },
                  who,
                );
              const statements = () =>
                executions.map(({ statement }) => {
                  if (statement.includes("commit_place_batch")) return "save";
                  if (statement.includes("INSERT INTO clockgrove.waiting_acts")) return "queue";
                  if (
                    statement.includes("visitor_authorized") &&
                    !statement.includes("read_partition_rows") &&
                    statement.includes("look_hearing")
                  )
                    return "look";
                  if (statement.includes("clockgrove.prepare_world_act")) return "receipt";
                  return statement.slice(0, 60);
                });
              const act = async (key: string, exit?: string) => {
                executions.length = 0;
                const result = await send(key, exit);
                await owner.clockAlarmPlan(scope, wall, generation, journal);
                await raw.releaseRead();
                const before = executions.length;
                const view = await owner.look(scope, context, looks, true);
                await raw.releaseRead();
                expect(statements().slice(before)).toEqual(["look"]);
                return { result, view };
              };
              await send("warm");
              await owner.look(scope, context, looks, true);
              for (const key of ["hello", "again"]) {
                const { result, view } = await act(key);
                expect(statements()).toEqual(["save", "look"]);
                expect(view).toMatchObject({ spaceId: "beacon.hall" });
                expect(result.outcome).toBe("committed");
                executions.length = 0;
                expect(await send(key)).toEqual(result);
                expect(statements()).toEqual(["receipt"]);
              }
              if (variant === "two-players") {
                executions.length = 0;
                const line = await send("hello-keeper", undefined, context, "beacon.master");
                expect(line).toMatchObject({
                  outcome: "committed",
                  addressed: { actorId: "beacon.master", voiceMode: "cognitive" },
                });
                expect(statements()).toEqual(["save"]);
                await expect(
                  send("silent", undefined, context, "beacon.desk"),
                ).rejects.toMatchObject({ code: "talk_unavailable" });
                await raw.releaseRead();
              }
              const refused = await act("bad", "missing");
              expect(refused.result.value).toMatchObject({
                status: "refused",
                refusal: { reason: expect.any(String) },
              });
              // Explaining a failed move replays the visitor's history after the save.
              expect(statements()[0]).toBe("save");
              expect(statements().filter((x) => x === "save")).toHaveLength(1);

              executions.length = 0;
              const both = await Promise.all([send("one"), send("two", undefined, alice)]);
              expect(both.map((r) => [r.commandId, r.outcome])).toEqual([
                ["one", "committed"],
                ["two", "committed"],
              ]);
              expect(statements()).toEqual(["save"]);
              // The fixture has minute deadlines. Step across two in a single admission.
              wall += 125_000n;
              expect((await act("due")).result.outcome).toBe("committed");
              expect(journal.batches.slice(-2)).toEqual([2, 1]);
              expect(statements()).toEqual(["save", "save", "look"]);
              expect((await act("walk", "north")).view).toMatchObject({
                spaceId: "beacon.gallery",
              });
              expect(statements()).toEqual(["save", "look"]);
              if (variant === "two-players") {
                await expect(
                  send("gone", undefined, context, "beacon.master"),
                ).rejects.toMatchObject({ code: "selection_unavailable" });
                await raw.releaseRead();
                expect(
                  await sql("SELECT count(*) FROM clockgrove.events WHERE command_id='gone'"),
                ).toBe("0");
              }
              expect(await act("wait", "south")).toMatchObject({
                result: { outcome: "waiting" },
                view: {
                  spaceId: "beacon.gallery",
                  acts: [{ commandId: "wait", status: "waiting" }],
                },
              });
              expect(statements()).toEqual(["queue", "look"]);
              if (variant === "two-players") {
                const loads = journal.loads;
                await submit("elsewhere", { text: "Hello" }, null, other, "visitor.say");
                executions.length = 0;
                expect((await send("stale")).outcome).toBe("committed");
                expect(statements()[0]).toBe("save");
                expect(
                  await sql(
                    "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id='stale' AND status='committed'",
                  ),
                ).toBe("1");
                expect([journal.loads - loads, journal.staleBatches]).toEqual([1, 1]);
                fail = true;
                executions.length = 0;
                await expect(send("failed", "north", alice)).rejects.toThrow();
                expect(statements()).toEqual(["save"]);
                expect(await owner.look(scope, alice, looks, true)).toMatchObject({
                  spaceId: "beacon.hall",
                });
                fail = false;
                await send("reload");
                const newer = await owner.claimClockOwner(scope, "replacement", generation);
                executions.length = 0;
                await expect(send("fenced", "north", alice)).rejects.toMatchObject({
                  kind: "owner-generation",
                  expected: generation,
                  actual: newer,
                });
                expect(statements()[0]).toBe("save");
                expect(
                  await sql(
                    "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id IN ('failed','fenced')",
                  ),
                ).toBe("0");
              }
            },
          );
        } finally {
          await proxy.close();
        }
      });
    });
  },
  30000,
);
