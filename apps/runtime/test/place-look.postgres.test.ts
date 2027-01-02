// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: Concurrent looks claim speech once even on stale probes and deliver a neighbouring game result once. Warm joined looks replay only new dark-room remarks. Joined looks, assisted choices and typed surroundings send one statement plus one for a cold pack or stale head in one place, several places and sealed rounds. Pauses, assists, dark introductions, mutes, suspensions, watcher inscriptions, passed media, confirmations, wait reports, waiting acts and undo and restart requests refresh without moving the head.
import { visitorKey } from "@clockgrove/application";
import { decodeCanonicalNode, decodeOpaqueId, encodeCanonicalNode } from "@clockgrove/contracts";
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

it.each(["two-players", "places", "places-rounds", "falling-light", "dark"] as const)(
  "counts the statements of a joined look in %s",
  async (variant) => {
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { sql, submit, target, route, identity, authorization } = await visitorFixture(
        fixture,
        variant,
        undefined,
        false,
        async (source) => {
          if (variant.startsWith("places") || variant === "dark") return;
          const path = "policies/visitors.json";
          const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
          if (variant === "falling-light")
            return putResource(source, "policies", path, {
              ...visitors,
              livingOnly: true,
              harm: true,
              playerNeeds: { harmSteps: { collapse: 10000 } },
              actLengths: { care: 0, pickup: 0 },
            });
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
              const news: import("../src/guest-citations.js").LookNews[] = [];
              const delivery = {
                through: -1n,
                ready: "all" as const,
                news: {
                  entering: true,
                  receive(value: (typeof news)[number]) {
                    news.push(value);
                  },
                },
              };
              const collect = (
                source: typeof owner,
                memory: InstanceType<typeof KeptLooks>,
                who = context,
              ) =>
                source.look(
                  scope,
                  who,
                  memory,
                  true,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  delivery,
                );
              // A fresh process has no cut for the unread arrival. A short history brings its own
              // start, so this is counted apart from a cold load with no news due.
              if (variant !== "dark") {
                const previous = await import("../src/world-commands.js");
                const memory = await import("../src/kept-looks.js");
                await collect(
                  new previous.PostgreSqlCommandOwner(raw),
                  new memory.KeptLooks(() => undefined),
                );
                await raw.releaseRead();
                expect(
                  executions.some(({ statement }) =>
                    statement.includes("FROM clockgrove.snapshots"),
                  ),
                ).toBe(false);
                expect(news).toHaveLength(1);
                news.length = 0;
                executions.length = 0;
              }
              // Provisioning uses the same process and loads the pack. Start a fresh owner module graph.
              vi.resetModules();
              const { PostgreSqlCommandOwner, worldAuthorization } = await import(
                "../src/world-commands.js"
              );
              const { KeptLooks } = await import("../src/kept-looks.js");
              const replaySizes: number[] = [];
              const unreadSizes: number[] = [];
              if (variant === "dark") {
                const query = raw.query.bind(raw);
                vi.spyOn(raw, "query").mockImplementation(async (text, values) => {
                  const result = await query(text, values);
                  for (const row of result.rows as {
                    replay?: { events: unknown[] };
                    unread?: { events: unknown[] | null };
                  }[]) {
                    if (row.replay) replaySizes.push(row.replay.events.length);
                    if (row.unread?.events) unreadSizes.push(row.unread.events.length);
                  }
                  return result;
                });
              }
              const owner = new PostgreSqlCommandOwner(raw);
              const first = await collect(owner, new KeptLooks(() => undefined));
              expect(news).toHaveLength(1);
              // Finish the cold reconstruction's deferred read transaction inside its wire count.
              await raw.releaseRead();
              if (variant === "dark") {
                expect(replaySizes).toEqual([]);
                expect(
                  executions.some(({ statement }) =>
                    statement.includes("FROM clockgrove.snapshots"),
                  ),
                ).toBe(true);
                expect(
                  executions.filter(({ statement }) => statement.includes("read_partition_rows")),
                ).toHaveLength(1);
              }
              expect(
                (variant === "dark" ? executions.slice(0, 2) : executions).map(({ statement }) => [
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
              if (variant === "dark") {
                expect(cold).not.toHaveProperty("people");
                expect(
                  (await submit("introduce", { text: "Hello" }, null, other, "visitor.say"))
                    .outcome,
                ).toBe("committed");
                const heard = await look(false, true);
                expect(heard).toMatchObject({ people: [{ id: other.personaId }] });
                expect(await look(false)).toEqual(heard);
                expect(heard).toEqual(await owner.look(scope, context));
                await raw.releaseRead();
                const remark = async (id: string) => {
                  expect((await submit(id, { text: id }, null, other, "visitor.say")).outcome).toBe(
                    "committed",
                  );
                };
                for (let i = 0; i < 50; i++) await remark(`remark-${i}`);
                expect(await collect(owner, kept)).toMatchObject({
                  people: [{ id: other.personaId }],
                });
                // The short history before the join, then the introduction and all 50 subsequent remarks.
                expect(unreadSizes).toEqual([5, 51]);
                expect(news.at(-1)?.speech.at(-1)?.text).toBe("remark-49");
                await raw.releaseRead();
                replaySizes.length = 0;
                unreadSizes.length = 0;
                executions.length = 0;
                await collect(owner, kept);
                expect(executions).toHaveLength(1);
                expect(unreadSizes).toEqual([]);
                expect(replaySizes).toEqual([0]);
                await remark("another");
                executions.length = 0;
                await collect(owner, kept);
                expect(executions.map((e) => e.statement.includes("read_partition_rows"))).toEqual([
                  false,
                  true,
                ]);
                expect(unreadSizes).toEqual([1]);
                expect(news.at(-1)?.speech.map((s) => s.text)).toEqual(["another"]);
                // Both the stale check and the fresh load start at the same folded head.
                expect(replaySizes).toEqual([0, 1, 1]);
                return;
              }
              expect(cold).toMatchObject({ people: [{ id: other.personaId }] });
              expect(await look(false)).toEqual(cold);
              if (variant === "two-players") {
                const snapshot = await owner.reader.lookSnapshot(
                  worldAuthorization(context),
                  scope,
                  identity,
                  false,
                  false,
                  () => {},
                  false,
                  true,
                );
                expect(snapshot?.requests.world?.roles).toEqual(
                  new Map([
                    ["join:event:0", ["member"]],
                    ["other:event:0", ["member"]],
                  ]),
                );
              }
              const combined = async () => {
                const expected = await owner.visitorWorld(scope, context);
                executions.length = 0;
                let world: typeof expected | undefined;
                await owner.look(
                  scope,
                  context,
                  kept,
                  true,
                  undefined,
                  undefined,
                  undefined,
                  (seen) => {
                    world = seen;
                  },
                  undefined,
                  delivery,
                );
                expect(executions).toHaveLength(1);
                expect(executions[0]?.statement).not.toContain("read_partition_rows");
                expect(world).toEqual(expected);
                return world;
              };
              for (let attempt = 0; attempt < 3; attempt++) await combined();
              if (variant === "places") {
                const births = "clockgrove_birth.world_birth_states";
                const clock = decodeCanonicalNode(
                  JSON.parse(await sql(`SELECT clock_policy FROM ${births}`)),
                );
                const played = JSON.stringify(
                  encodeCanonicalNode({ ...(clock as object), time: "play" }),
                );
                await sql(
                  `SET session_replication_role = replica; UPDATE ${births} SET clock_policy = '${played}'`,
                );
                expect((await combined())?.ready).toContainEqual(
                  expect.objectContaining({ kind: "sleep" }),
                );
              }
              if (variant === "two-players") {
                await sql(`INSERT INTO clockgrove.member_feed_cursors
                 (tenant_id,world_id,timeline_id,principal_id,journal_position,guest_assists)
                 VALUES ('${tenantId}','${worldId}','${timelineId}','reader',0,false)
                 ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE SET guest_assists=false`);
                expect(await combined()).toMatchObject({ assists: false, ready: [] });
                await sql(`INSERT INTO clockgrove.world_modes(tenant_id,world_id,timeline_id,space_id,mode,principal_id)
                  VALUES ('${tenantId}','${worldId}','${timelineId}','${scope.spaceId}','paused','alice')`);
                expect(await look(false)).toMatchObject({ mode: "paused" });
                await sql("UPDATE clockgrove.world_modes SET mode='active'");
                expect(await look(false)).not.toHaveProperty("mode");
              }
              if (variant === "falling-light") {
                const agree = { action: { kind: "harm-agreement", choice: "present" } };
                for (const actor of [identity, other])
                  expect(
                    (await submit(actor.principalId, agree, null, actor, "visitor.care")).outcome,
                  ).toBe("committed");
                const lift = async (id: string, confirmCommandId?: string) =>
                  submit(
                    id,
                    {
                      action: { kind: "pickup", objectId: "beacon.chair" },
                      ...(confirmCommandId && { confirmCommandId }),
                    },
                    BigInt(await sql("SELECT revision FROM clockgrove.partition_states")),
                    identity,
                    "visitor.mobility",
                  );
                expect((await lift("lift")).value).toMatchObject({
                  refusal: { code: "confirmation-required" },
                });
                expect((await lift("yes", "lift")).outcome).toBe("committed");
                const fallen = await look(false, true);
                expect(fallen).toMatchObject({ condition: { fatal: true } });
                expect(fallen).not.toHaveProperty("condition.fatalQuestion");
                const action = { kind: "fatal", agree: ["harm", "fatal"] };
                const warning = await submit("step", { action }, null, identity, "visitor.care");
                expect(warning.value).toMatchObject({ refusal: { code: "confirmation-required" } });
                expect(await look(false)).toMatchObject({
                  condition: {
                    fatalQuestion: {
                      question:
                        "This will end your body's life permanently. Your possessions stay with your body in Lighthouse hall. No saved points will be erased. Take the fatal step?",
                      yes: { kind: "fatal", confirm: "step" },
                      no: "Leave the step unconfirmed.",
                    },
                  },
                });
                return;
              }
              const item = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
              await sql(`INSERT INTO clockgrove.media_items(tenant_id,world_id,item_id,principal_id,kind,state,words)
                VALUES ('${tenantId}','${worldId}','${item}','reader','photo','words','A pier'),
                       ('${tenantId}','${worldId}','aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeef','alice','sound','words','Wind')`);
              const menu = async () => {
                executions.length = 0;
                const around = await owner.surroundings(scope, context, kept);
                expect(around.people.map(({ id }) => id)).toEqual([other.personaId]);
                expect(executions).toHaveLength(1);
                expect(executions[0]?.statement).toContain("look_hearing");
                expect(executions[0]?.statement).not.toContain("read_partition_rows");
                return around.passed;
              };
              expect(await menu()).toEqual([{ item, kind: "photo" }]);
              await sql(
                `UPDATE clockgrove.media_items SET state='erased',words=NULL WHERE item_id='${item}'`,
              );
              expect(await menu()).toEqual([]);
              expect(
                (await submit("speak", { text: "Hello" }, null, other, "visitor.say")).outcome,
              ).toBe("committed");
              // An app checkpoint records the look without consuming the speech.
              if (variant === "two-players") {
                // Asking about the wrong room cannot acknowledge the speech.
                const refused = new KeptLooks(() => undefined);
                await owner.look(
                  scope,
                  context,
                  refused,
                  true,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  { ...delivery, news: { ...delivery.news, placeId: "elsewhere" } },
                );
                expect(news.at(-1)?.speech).toEqual([]);
                const app = new KeptLooks(() => undefined);
                executions.length = 0;
                await owner.look(
                  scope,
                  context,
                  app,
                  true,
                  owner.lookCheckpoint(scope, context),
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  { ready: "all", through: -1n },
                );
                expect(executions).toHaveLength(1);
              }
              executions.length = 0;
              news.length = 0;
              await withClient(fixture.environment, async (second) => {
                const otherOwner = new PostgreSqlCommandOwner(second);
                await Promise.all([collect(owner, kept), collect(otherOwner, kept)]);
              });
              expect(executions.map((e) => e.statement.includes("read_partition_rows"))).toEqual([
                false,
                true,
              ]);
              expect(news).toHaveLength(2);
              expect(news.flatMap((n) => n.speech.map((s) => s.text))).toEqual(["Hello"]);
              expect(await look(false)).toMatchObject({ people: [{ id: other.personaId }] });
              if (variant === "places-rounds") {
                const keys = `'${tenantId}','${worldId}','${timelineId}'`;
                await sql(`INSERT INTO clockgrove.waiting_acts
                  (tenant_id,world_id,timeline_id,space_id,command_id,principal_id,persona_id,act,takes,request_hash,request)
                  VALUES (${keys},'${scope.spaceId}','pending','reader','reader-persona','speak',0,repeat('0',64),'{}');
                  INSERT INTO clockgrove.undo_lines(tenant_id,world_id,timeline_id) VALUES (${keys}) ON CONFLICT DO NOTHING;
                  WITH point AS (
                    INSERT INTO clockgrove.undo_points(tenant_id,world_id,timeline_id,principal_id,persona_id,entry,xid,seen)
                    VALUES (${keys},'alice','alice-persona',false,pg_current_xact_id(),pg_current_snapshot()) RETURNING point_id
                  ) INSERT INTO clockgrove.undo_requests(tenant_id,world_id,timeline_id,request_id,point_id,asked_by,agreed)
                  SELECT ${keys},'undo-speech',point_id,'alice-persona','{}' FROM point`);
                expect(await look(false)).toMatchObject({
                  acts: [{ commandId: "pending", act: "speak", status: "waiting" }],
                  undo: { undoId: "undo-speech" },
                });
                await sql(`DELETE FROM clockgrove.waiting_acts WHERE command_id='pending';
                  DELETE FROM clockgrove.undo_requests WHERE request_id='undo-speech';
                  INSERT INTO clockgrove_birth.kept_worlds(tenant_id,world_id,person_id,guest)
                  VALUES ('${tenantId}','${worldId}','alice',false);
                  UPDATE clockgrove_birth.kept_worlds SET proposal=jsonb_build_object(
                    'action','restart','id','start-over','yes','{}'::jsonb,
                    'progress',clockgrove.kept_world_progress(${keys},person_id,entry)) WHERE world_id='${worldId}'`);
                attendance = false;
                const restarted = await look(false);
                expect(restarted).not.toHaveProperty("acts");
                expect(restarted).not.toHaveProperty("undo");
                expect(restarted).toMatchObject({ restart: { privateWorldId: worldId } });
                await sql(
                  `UPDATE clockgrove_birth.kept_worlds SET proposal=NULL WHERE world_id='${worldId}'`,
                );
                expect(await look(false)).not.toHaveProperty("restart");
              }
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
                const snapshots = vi.spyOn(owner.reader, "lookSnapshot");
                expect(await collect(owner, kept, watcher)).toMatchObject({ watching: true });
                expect(await snapshots.mock.results.at(-1)?.value).toMatchObject({
                  news: { atJoin: false },
                });
                snapshots.mockRestore();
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
                // A seat at the other table learns its own ending without
                // advancing this room. No local event or look cache invalidation.
                const away = {
                  ...identity,
                  worldMembershipId: "upstairs",
                  personaId: "upstairs-persona",
                };
                const ending = {
                  action: "game-ended",
                  gameId: "game-1",
                  game: "race",
                  ending: "over",
                  name: "Over",
                  says: "The race ended.",
                  players: [{ ...away, score: 1, result: "win" }],
                  spaces: ["beacon.store"],
                };
                await sql(`SET session_replication_role=replica;
                  INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
                  SELECT tenant_id,world_id,timeline_id,'beacon.store','reader','upstairs','upstairs-persona',roles,grants,privacy_ceiling,now()
                  FROM clockgrove.world_memberships WHERE principal_id='reader';
                  INSERT INTO clockgrove.events(event_id,tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,stream_sequence,partition_sequence,event_type,schema_version,simulation_time,command_id,correlation_id,principal_id,privacy_class,payload_hash,attribution,policy_versions,payload,event_bytes)
                  SELECT 'result',tenant_id,world_id,timeline_id,partition_id,space_id,'away',1,1,'visitor.commons',2,0,'game','game','reader','public_scene','hash','{}','{}','{"fact":${JSON.stringify(ending)}}','{}'
                  FROM clockgrove.partition_states WHERE space_id='beacon.store';
                  UPDATE clockgrove.partition_states SET covered_head_sequence=1 WHERE space_id='beacon.store';`);
                news.length = 0;
                executions.length = 0;
                await collect(owner, kept);
                await collect(owner, kept);
                expect(executions).toHaveLength(2);
                expect(
                  news.map((n) => n.items.map((i) => ("text" in i ? i.text : i.speech))),
                ).toEqual([["The race ended. You won."], []]);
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
