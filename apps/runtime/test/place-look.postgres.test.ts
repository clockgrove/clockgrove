// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: Watcher inscriptions, play wait reports and joined owner looks send one statement plus one for a cold pack or stale head in a single place, multiple places and sealed rounds. A mute hides a game inscription and suspension hides a visitor without moving the head.
import { visitorKey } from "@clockgrove/application";
import { decodeOpaqueId, encodeCanonicalNode } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { withClient } from "./world-fixture.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.each(["two-players", "places", "places-rounds"] as const)(
  "counts the statements of a joined look in %s",
  async (variant) => {
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { sql, submit, target, route, identity, authorization } = await visitorFixture(
        fixture,
        variant,
        undefined,
        false,
        async (source) => {
          if (variant !== "two-players") return;
          const path = "policies/visitors.json";
          const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
          await putResource(source, "policies", path, {
            ...visitors,
            games: [
              {
                id: "visits",
                name: "Visits",
                about: "Tell what happened.",
                players: { min: 1, max: 2 },
                start: { on: "world" },
                question: [{ ask: "Who arrived first?", answer: "person", event: "joined" }],
                endings: [
                  {
                    id: "told",
                    name: "Told",
                    how: "Give the account.",
                    says: "The account holds.",
                    result: "win",
                    when: { is: "account-held" },
                    world: "stops",
                    carryover: { kind: "writing", space: "beacon.hall", maxLength: 8, keep: 1 },
                  },
                ],
              },
            ],
          });
        },
      );
      const { tenantId, worldId, timelineId } = target;
      const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
      const caller = {
        version: 1,
        ...scope,
        ...identity,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "look",
        requestId: "look",
        codeVersion: "test",
        protocolVersion: 1,
      } as const;
      const context = constructTrustedExecutionContext(caller);
      const other = {
        principalId: decodeOpaqueId("alice", "PrincipalId"),
        worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
        personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
      };
      await sql(`INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','alice');
 INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
 FROM clockgrove.world_memberships WHERE principal_id='reader'`);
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
              // Provisioning uses the same process and loads the pack. Start a fresh owner module graph.
              vi.resetModules();
              const { PostgreSqlCommandOwner } = await import("../src/world-commands.js");
              const { KeptLooks } = await import("../src/kept-looks.js");
              const owner = new PostgreSqlCommandOwner(raw);
              const first = await owner.look(scope, context, new KeptLooks(() => undefined));
              expect(
                executions.map(({ statement }) => [
                  statement.includes("read_partition_rows"),
                  statement.includes("pack_artifact_resources"),
                  statement.includes("authoring_declarations"),
                ]),
              ).toEqual([
                [true, false, false],
                [false, true, true],
              ]);
              const kept = new KeptLooks(() => undefined);
              let attendance: boolean | null = null;
              const lookAs = async (who: typeof context, ...loads: boolean[]) => {
                executions.length = 0;
                const seen = await owner.look(
                  scope,
                  who,
                  kept,
                  true,
                  undefined,
                  ({ unattended }) => {
                    expect(unattended).toBe(attendance);
                    return undefined;
                  },
                );
                expect(
                  executions.map(({ statement: query }) => [
                    query.includes("visitor_authorized"),
                    query.includes("read_partition_rows"),
                  ]),
                ).toEqual(loads.map((load) => [true, load]));
                return seen;
              };
              const look = (...loads: boolean[]) => lookAs(context, ...loads);
              const cold = await look(true);
              expect(cold).toEqual(first);
              expect(cold).toMatchObject({ people: [{ id: other.personaId }] });
              expect(await look(false)).toEqual(cold);
              expect(
                (await submit("speak", { text: "Hello" }, null, other, "visitor.say")).outcome,
              ).toBe("committed");
              expect(await look(false, true)).toMatchObject({ people: [{ id: other.personaId }] });
              if (variant === "two-players") {
                await sql(`INSERT INTO clockgrove_birth.kept_worlds
                  (tenant_id,world_id,person_id,guest,game_writings)
                  VALUES ('${tenantId}','${worldId}','reader',false,
                    ARRAY['{"destination":"beacon.hall","words":"Lamp","writer":"alice"}'::jsonb])`);
                attendance = false;
                expect(await look(false)).toMatchObject({
                  description: expect.stringContaining("Written here: “Lamp”"),
                });
                await sql(`INSERT INTO clockgrove.player_mutes
                  (tenant_id,world_id,principal_id,muted_id,persona_id)
                  VALUES ('${tenantId}','${worldId}','reader','alice','alice-persona')`);
                expect(await look(false)).toMatchObject({
                  description: expect.not.stringContaining("Lamp”"),
                });
                await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${tenantId}','watcher');
                  INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
                  SELECT tenant_id,world_id,timeline_id,space_id,'watcher','watcher-member','watcher-persona','{world-guest,world-watcher}','{runtime:world-observe}',privacy_ceiling,now()
                  FROM clockgrove.world_memberships WHERE principal_id='reader'`);
                const watcher = constructTrustedExecutionContext({
                  ...caller,
                  roles: ["world-guest", "world-watcher"],
                  grants: ["runtime:world-observe"],
                  principalId: decodeOpaqueId("watcher", "PrincipalId"),
                  worldMembershipId: decodeOpaqueId("watcher-member", "WorldMembershipId"),
                  personaId: decodeOpaqueId("watcher-persona", "WorldPersonaId"),
                });
                expect(await lookAs(watcher, false)).toMatchObject({
                  watching: true,
                  description: expect.stringContaining("Written here: “Lamp”"),
                });
              }
              await sql(`SELECT clockgrove.suspend_visitor('${tenantId}','${worldId}','alice')`);
              const alone = await look(false);
              expect(alone).toMatchObject({ ok: true });
              expect(alone).not.toHaveProperty("people");
              if (variant === "places") {
                // The last three events stand for a skip vote, its release and a clock award.
                // Rebuild from the journal alone and leave the physical head unchanged.
                const commandId = "skip-vote";
                const clock = {
                  schemaVersion: 1,
                  version: 2n,
                  running: true,
                  time: "play",
                  simulationAnchor: 123n,
                  wallAnchor: 0n,
                  simulationMillisecondsPerWallMillisecond: 1,
                  catchUpCapMs: 86_400_000n,
                };
                const vote = encodeCanonicalNode({
                  ...clock,
                  skip: [{ ...identity, allowed: true, until: 200n, requestId: commandId }],
                });
                const released = encodeCanonicalNode({
                  ...clock,
                  reports: [{ player: visitorKey(identity), requestId: commandId, changes: [] }],
                  wait: { commandId: "release" },
                });
                const credit = { at: "123", act: "wait", says: "Stood watch." };
                const fact = {
                  action: "game-points",
                  gameId: "watch",
                  ...identity,
                  points: "guard",
                  worth: 4,
                  credit,
                };
                const here = `world_id='${worldId}' AND space_id='${scope.spaceId}'`;
                const last = BigInt(
                  await sql(`SELECT max(partition_sequence) FROM clockgrove.events WHERE ${here}`),
                );
                await sql(`SET session_replication_role=replica;
                  UPDATE clockgrove.events SET event_type='ClockPolicyChanged',command_id='${commandId}',
                    attribution='${JSON.stringify(identity)}',payload='{"clockPolicy":${JSON.stringify(vote)}}'
                    WHERE ${here} AND partition_sequence=${last - 2n};
                  UPDATE clockgrove.events SET event_type='ClockPolicyChanged',command_id='release',
                    payload='{"clockPolicy":${JSON.stringify(released)}}'
                    WHERE ${here} AND partition_sequence=${last - 1n};
                  UPDATE clockgrove.events SET event_type='visitor.commons',command_id='award',simulation_time=123,
                    payload='{"fact":${JSON.stringify(fact)}}' WHERE ${here} AND partition_sequence=${last};
                  UPDATE clockgrove.partition_states SET clock_policy=NULL WHERE ${here}`);
                const projected = await look(false);
                expect(projected).toEqual(await owner.look(scope, context));
                expect(projected).toMatchObject({
                  acts: [
                    {
                      commandId,
                      act: "wait",
                      status: "committed",
                      value: {
                        waited: { simulationTime: "123" },
                        scoreChanges: [{ ...credit, gameId: "watch", worth: 4 }],
                      },
                    },
                  ],
                });
              }
            },
          );
        } finally {
          await proxy.close();
        }
      });
    });
  },
);
