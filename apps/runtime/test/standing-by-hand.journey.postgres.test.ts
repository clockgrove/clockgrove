// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: A player's acts leave the same events, dispatches, schedules, world rows and resident
//   memories whether the player does them or a standing instruction does, and both replay to the same state.
import {
  executeWorldCommand,
  type JournalExecuteResult,
  type UnshownCommit,
  verifyPartitionReplay,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { perceptionReplayPorts, recordCommittedPerceptions } from "../src/perceptions.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { settledReactions, visitorFixture } from "./visitor-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  withClient,
} from "./world-fixture.js";

const bo = {
  principalId: decodeOpaqueId("bo", "PrincipalId"),
  worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
  personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
};

/** Ada, talking and with a hammer in hand, goes after Bo and later listens: by hand, or as told ahead. */
async function play(fixture: DatabaseFixture, byHand: boolean) {
  const world = await visitorFixture(fixture, "planted", undefined, true);
  const { sql, submit, identity: ada, target, route, authorization, provisioned, visitors } = world;
  await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','bo');
 INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,space_id,'bo','bo-member','bo-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
  const json = async (query: string) => JSON.parse((await sql(query)) || "null");
  return withClient(fixture.environment, async (client: PostgreSqlClient) => {
    const artifacts = new PostgreSqlArtifactStore(client);
    const notices: { result: JournalExecuteResult; unshown: UnshownCommit | undefined }[] = [];
    const journal = new PostgreSqlWorldCommandJournal(client, {
      notify: async (result, unshown) => {
        notices.push({ result, unshown });
      },
    });
    const committed = async (answer: ReturnType<typeof submit>) => {
      expect((await answer).value).not.toHaveProperty("refusal");
      const notice = notices.at(-1)!;
      await recordCommittedPerceptions(client, artifacts, notice.result);
      return notice;
    };
    const act = async (key: string, by: typeof ada, input?: string | object, type?: string) => {
      const revision = BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const expected = input === undefined ? null : revision;
      return committed(submit(key, input, expected, by, type, undefined, journal));
    };
    const stand = (key: string, instruction: object) =>
      act(key, ada, { instruction }, "visitor.stand");

    await act("ada-here", ada);
    await act("bo-here", bo);
    await act("take", ada, { kind: "pickup", objectId: "beacon.hammer" });
    await act("hail", ada, { text: "Good evening.", actorId: "beacon.master" }, "visitor.say");
    if (!byHand) await stand("follow", { kind: "follow", personaId: bo.personaId });
    await act("bo-north", bo, "north");
    if (byHand) await act("ada-north", ada, "north");

    if (!byHand) await stand("search", { kind: "task", task: "listen" });
    const time = BigInt(await sql("SELECT simulation_time FROM clockgrove.partition_states"));
    const { perception } = new PostgreSqlCommandOwner(client).behaviorPorts(
      provisioned.authorization,
      { ...target, spaceId: route.spaceId },
    );
    // The keeper walks to its food as time passes, which the pack's props leave unsaid.
    const mobility = visitors.policy.mobility!;
    const keeper = { id: "beacon.keeper-kind", mobility: "world" as const };
    const policy = {
      ...visitors.policy,
      mobility: { ...mobility, archetypes: [...mobility.archetypes, keeper] },
    };
    const behavior = { ...provisioned.behavior, visitorPolicyFor: async () => policy };
    let listened: (typeof notices)[number] | undefined;
    // The first pass after an instruction catches up on it; the second starts where the last act ended.
    for (const [index, key] of ["tick", "tock"].entries()) {
      const until = time + 1000n * BigInt(index + 1);
      const tick = commandRequest(provisioned, advanceCommand(provisioned.world, key, until, null));
      listened = await committed(executeWorldCommand(tick, { journal, behavior, perception }));
      if (byHand)
        listened = await act(`${key}-listen`, ada, { action: { kind: "listen" } }, "visitor.sense");
    }

    const verifier = {
      ...authorization,
      principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
    };
    const replay = await verifyPartitionReplay(
      verifier,
      { ...target, ...route },
      "exact",
      perceptionReplayPorts(client, artifacts, verifier),
    );
    expect(replay.mismatches).toEqual([]);
    const crossing = byHand ? "ada-north" : "bo-north";
    const acts = [crossing, ...(byHand ? ["tick-listen", "tock-listen"] : ["tick", "tock"])]
      .map((key) => `'${key}'`)
      .join();
    const head = BigInt(await sql("SELECT covered_head_sequence FROM clockgrove.partition_states"));
    return {
      facts: {
        // Whose instruction it was is the only thing the events of the act say besides.
        events: await json(
          `SELECT json_agg(json_build_array(event_type,privacy_class,simulation_time,CASE WHEN payload ? 'kernelEvent' THEN NULL ELSE payload END) ORDER BY partition_sequence) FROM clockgrove.events WHERE principal_id='reader' AND command_id IN (${acts})`,
        ),
        dispatches: await json(
          `SELECT json_agg(json_build_array(channel,status,privacy_class)) FROM clockgrove.event_dispatches WHERE dispatch_id='${crossing}:dispatch:world-reactions'`,
        ),
        schedules: await json(
          "SELECT json_agg(json_build_array(schedule_id,idempotency_key,status,due_at,item) ORDER BY schedule_id,idempotency_key) FROM clockgrove.partition_schedules",
        ),
        rows: await json(
          "SELECT json_agg(json_build_array(collection,row_key,value) ORDER BY collection,row_key) FROM clockgrove.partition_state_rows WHERE collection<>'visitor'",
        ),
        memories: await json(
          `SELECT json_agg(json_build_array(cognitive.actor_id,cognitive.event_type,event.event_type) ORDER BY cognitive.actor_id,cognitive.actor_sequence) FROM clockgrove.cognitive_events AS cognitive JOIN clockgrove.events AS event ON event.event_id=cognitive.payload->>'sourceEventId' WHERE event.principal_id='reader' AND event.command_id IN (${acts})`,
        ),
      },
      // The rule pass is told of the whole command, though its receipt withholds what Ada did.
      settled: await settledReactions(sql, client),
      told:
        listened!.unshown?.partitionSequence ?? listened!.result.events.at(-1)!.partitionSequence,
      head,
    };
  });
}

it("does by instruction all that the same acts do by hand", async () => {
  const played = (byHand: boolean) =>
    withDisposableDatabase((fixture: DatabaseFixture) => play(fixture, byHand));
  const [hand, told] = await Promise.all([played(true), played(false)]);
  expect(hand.facts).toMatchObject({
    dispatches: [["world-reactions", "pending", "public_scene"]],
    memories: [
      ...["beacon.master", "beacon.pilot"].flatMap((actor) => [
        [actor, "PerceptionRecorded", "VisitorTransition"],
        [actor, "EpisodeRecorded", "VisitorTransition"],
      ]),
      ...["tick", "tock"].flatMap(() => [
        ["beacon.pilot", "PerceptionRecorded", "VisitorSpeech"],
        ["beacon.pilot", "EpisodeRecorded", "VisitorSpeech"],
      ]),
    ],
  });
  expect(told.facts).toEqual(hand.facts);
  expect(told.settled).toEqual(
    ["hail", "bo-north", "tick", "tock"].map((key) => `${key} consumed`),
  );
  expect(hand.settled).toEqual(
    ["hail", "ada-north", "tick", "tock"].map((key) => `${key} consumed`),
  );
  expect([hand.told, told.told]).toEqual([hand.head, told.head]);
});
