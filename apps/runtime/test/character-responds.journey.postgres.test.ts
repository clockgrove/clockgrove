// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A knock is answered by whoever it is made at; a bell rung in one room brings the character who heard it and not another out of
//   earshot; the record names the perception that caused the act and why follows it back; a
//   character a player talks with stays off its routine until they are done, unless its own rule
//   breaks it off and the player is told why; there a rule on what burns fires when a visitor lights a
//   thing, and what a visitor finds stays a position to the rules; with no model, and the history replays exactly
import { decodeCanonicalNode, VISITOR_SENSE } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlRuleReplayReader,
  PostgreSqlWorldOwnerReader,
  withClientTransaction,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { BELL_REASON } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { runWithGuestCitations } from "../src/guest-citations.js";
import { readGuestPerceptions } from "../src/guest-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { type NativeWorldOwner, runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

process.env.NATIVE_RULE_EXECUTION = "on";
const RINGER = "outsider-session-token";
const [keeper, pilot, bell, hammer] = [
  "beacon.master",
  "beacon.pilot",
  "beacon.bell",
  "beacon.hammer",
];

function journey(owner: NativeWorldOwner) {
  const settle = async () => {
    for (const pass of ["perception-passes", "rule-passes"])
      expect(
        (await owner.request(`/scene/${pass}?${new URLSearchParams(owner.scope)}`, null)).status,
      ).toBe(200);
  };
  const act = async (
    key: string,
    type: string,
    fields: object,
    credential?: string,
    status = 200,
  ) => {
    const revision = BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
    const command = advanceCommand(owner.world, key, 0n, revision);
    const result = await owner.submit(
      { ...command, type, payload: { schemaVersion: 1, ...fields } },
      {},
      credential,
    );
    expect(result.status, JSON.stringify(result.body)).toBe(status);
    await settle();
    return decodeCanonicalNode(result.body);
  };
  const advance = async (key: string, minutes: number) => {
    const time = BigInt(await owner.sql("SELECT simulation_time FROM clockgrove.partition_states"));
    const target = time + BigInt(Math.round(minutes * 60_000));
    const result = await owner.submit(advanceCommand(owner.world, key, target, null));
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    await settle();
  };
  /** Each event of `types` in order, with who acted, what caused it and what it says. */
  const events = async (...types: string[]) =>
    JSON.parse(
      await owner.sql(`SELECT coalesce(jsonb_agg(jsonb_build_object('id',event_id,'type',event_type,
        'actor',attribution->>'effectiveActorId','cause',causation_id,
        'firing',(SELECT f.firing_id FROM clockgrove.rule_firings f WHERE f.command_id=e.command_id),
        'payload',payload->'kernelEvent') ORDER BY partition_sequence),'[]')
        FROM clockgrove.events e WHERE event_type = ANY('{${types.join(",")}}')`),
    ).map((event: { payload: never }) => ({
      ...event,
      payload: (decodeCanonicalNode(event.payload) as { payload: object }).payload,
    }));
  const enter = async () => {
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe');
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) SELECT tenant_id,'principal-outsider' FROM clockgrove.tenants;
      INSERT INTO clockgrove.world_memberships
        (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider','persona-outsider',roles,grants,privacy_ceiling,now()
        FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
    await act("join", "visitor.join", {});
    await act("ringer-join", "visitor.join", {}, RINGER);
    await act("take", "visitor.mobility", { action: { kind: "pickup", objectId: hammer } }, RINGER);
  };
  /** What the talker perceived since the last read, or why it perceived `eventIds`, as a guest is told. */
  const perceives = async (eventIds?: string[]) => {
    const [principalId, worldMembershipId, personaId] = (
      await owner.sql(`SELECT principal_id||' '||membership_id||' '||persona_id
        FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`)
    ).split(" ");
    const context = constructTrustedExecutionContext({
      version: 1,
      ...owner.scope,
      principalId,
      worldMembershipId,
      personaId,
      ...testPlayerCaller,
      roles: ["member", "world-guest"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      correlationId: "perceives",
      requestId: "perceives",
      codeVersion: "test",
      protocolVersion: 1,
    } as never);
    return runWithGuestCitations({ RUNTIME_SIGNING_SECRET: "fixture-signing" }, () =>
      owner.withSqlClient((client) =>
        readGuestPerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          undefined,
          owner.scope as never,
          context,
          eventIds && { eventIds },
        ),
      ),
    );
  };
  return { act, advance, enter, events, perceives, settle };
}

it("answers a bell only from where it was heard, breaking off a talk and telling the player why", async () => {
  await runNativeWorldOwnerJourney("fixture+bell", async (owner) => {
    const { act, enter, events, perceives } = journey(owner);
    await enter();

    // The keeper turns at a voice in the hall, and calls out at the glass; the pilot hears that next door.
    await act("hello", "visitor.say", { text: "Good evening." });
    const strike = { toolId: hammer, targetId: "beacon.glass", use: "strike" };
    expect(await act("warning", "visitor.use", strike, RINGER, 409)).toMatchObject({
      value: { refusal: { code: "confirmation-required" } },
    });
    await act("smash", "visitor.use", { ...strike, confirmCommandId: "warning" }, RINGER);
    expect(await events("character.turned", "character.called")).toMatchObject([
      {
        actor: keeper,
        cause: "hello:event:0",
        payload: { objectId: keeper, towardId: "beacon.desk" },
      },
      {
        actor: keeper,
        cause: "smash:event:0",
        payload: { objectId: keeper, text: "Mind the glass!" },
      },
      { actor: pilot, payload: { objectId: pilot, text: "What broke?" } },
    ]);
    // However long the world's own phrase, what a player is told holds the words and fits a caption.
    const called = (await perceives()).perceived.find((text) => text.includes("Mind the glass!"))!;
    expect(called).toMatch(/… “Mind the glass!”$/u);
    expect(called).toHaveLength(4096);

    // Handed the axe, the keeper looks at it; the pilot, who sees nothing of it next door, does nothing.
    const answers = async (cause: string) =>
      (await events("character.turned", "character.called"))
        .filter((event: { cause: string }) => event.cause === `${cause}:event:0`)
        .map(({ actor, payload }: { actor: string; payload: object }) => ({ actor, payload }));
    const did = (id: string, act: object) => [{ actor: id, payload: { objectId: id, ...act } }];
    const axe = "beacon.axe-01";
    await act("lift", "visitor.mobility", { action: { kind: "pickup", objectId: axe } });
    const recipient = { kind: "character", objectId: keeper };
    await act("gift", "visitor.mobility", { action: { kind: "give", objectId: axe, recipient } });
    expect(await answers("gift")).toEqual(did(keeper, { towardId: axe }));

    // One visitor talks with the pilot while the other climbs to the bell and rings it.
    await act("north", "visitor.move", { exit: "north" });
    await act("tide", "visitor.say", { text: "When does the tide turn?", actorId: pilot });
    await act("north-ringer", "visitor.move", { exit: "north" }, RINGER);
    // The keeper answers a knock heard faintly from the next room; the pilot does not, as it is not at him.
    await act("knock", "visitor.sound", { action: { kind: "knock" } }, RINGER);
    expect(await answers("knock")).toEqual(did(keeper, { text: "Who is up there?" }));
    await act("up-ringer", "visitor.move", { exit: "up" }, RINGER);
    await perceives();
    await act("ring", "visitor.use", { toolId: hammer, targetId: bell, use: "strike" }, RINGER);

    const [ended, left, arrived, ...others] = await events(
      "exchange.ended",
      "character.left",
      "character.arrived",
    );
    expect(others).toEqual([]);
    const caused = { actor: pilot, cause: "ring:event:0", firing: expect.any(String) };
    expect([ended, left, arrived]).toMatchObject([
      {
        ...caused,
        type: "exchange.ended",
        payload: {
          actorId: pilot,
          personaId: "persona-runtime",
          by: "character",
          reason: BELL_REASON,
        },
      },
      { ...caused, type: "character.left", payload: { toSpaceId: "beacon.tower" } },
      { ...caused, type: "character.arrived", payload: { spaceId: "beacon.tower" } },
    ]);

    // The firing names the pilot's own perception of the ring; the keeper had none, and fired nothing.
    expect(
      await owner.sql(`SELECT f.rule_id||'|'||f.disposition||'|'||p.actor_id||'|'||(p.payload->>'sourceEventId')
        FROM clockgrove.rule_firings f JOIN clockgrove.cognitive_events p ON p.event_id=f.trigger->>'key'
        WHERE f.firing_id='${arrived.firing}' AND f.trigger->'perceived'->>'eventId'='ring:event:0'`),
    ).toBe("beacon.pilot-go-sound|committed|beacon.pilot|ring:event:0");
    expect(
      await owner.sql(`SELECT count(*) FROM clockgrove.cognitive_events
        WHERE actor_id='${keeper}' AND payload->>'sourceEventId'='ring:event:0'`),
    ).toBe("0");
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.rule_firings WHERE rule_id='beacon.master-go-sound'",
      ),
    ).toBe("0");

    // Of the ring next door the pilot knew the bell, and nothing of the hammer that struck it.
    expect(
      await owner.sql(`SELECT payload->'perceived'->>'recognizedId' FROM clockgrove.cognitive_events
        WHERE event_type='PerceptionRecorded' AND actor_id='${pilot}' AND payload->>'sourceEventId'='ring:event:0'`),
    ).toBe(bell);
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.rule_firings WHERE rule_id='beacon.pilot-hammer'",
      ),
    ).toBe("0");

    // Why leads from the pilot's arrival to the ring, for whoever asks and for the player it left.
    const why = await owner.request("/v1/runtime/why", {
      version: 1,
      ...owner.scope,
      eventId: arrived.id,
    });
    expect(why.body).toMatchObject({
      links: { parents: ["ring"] },
      perceivedCause: { eventId: "ring:event:0", commandId: "ring" },
    });
    const heard = "You hear a sharp blow from the way “up”.";
    const told = `Pilot breaks off your talk: “${BELL_REASON}”`;
    expect((await perceives()).perceived).toEqual([heard, told, "Pilot leaves."]);
    expect((await perceives([ended.id])).events).toEqual([
      expect.objectContaining({
        text: told,
        why: {
          explanation: "They were following a rule they keep.",
          reasonCode: "direct-target",
          modality: "social",
          causes: [expect.objectContaining({ text: heard })],
        },
      }),
    ]);

    // Shown the hammer where it went, the pilot answers that by its own rule too.
    await act("show", "visitor.use", { toolId: hammer, targetId: pilot, use: "show" }, RINGER);
    expect(await answers("show")).toEqual(did(pilot, { text: "Who has my hammer?" }));
    // He answers a knock made at him too.
    const at = { kind: "character", characterId: pilot };
    await act("knock-at", "visitor.sound", { action: { kind: "knock", at } }, RINGER);
    expect(await answers("knock-at")).toEqual(did(pilot, { text: "Yes, I hear you." }));
    await expectHistoryReplayInert(owner);
  });
}, 180_000);

it("keeps a character off its routine until the player it talks with is done", async () => {
  await runNativeWorldOwnerJourney("fixture+bell", async (owner) => {
    const { act, advance, enter, events } = journey(owner);
    await enter();
    const walks = async () =>
      (await events("movement.started")).filter(
        ({ payload }: { payload: { objectId: string } }) => payload.objectId === keeper,
      ).length;
    await act("greet", "visitor.say", { text: "How is the lamp?", actorId: keeper });
    // Each word keeps the talk open; the keeper's own decisions come due all the while.
    for (const round of [1, 2, 3]) {
      await advance(`talking-${round}`, 4);
      expect(await walks()).toBe(0);
      await act(`word-${round}`, "visitor.say", { text: "And the oil?" });
    }
    await act("goodbye", "visitor.move", { exit: "north" });
    expect(await events("exchange.ended")).toMatchObject([
      { payload: { actorId: keeper, by: "player" } },
    ]);
    // Alone, it follows its routine again at its next decision, and sets off.
    const wait =
      await owner.sql(`SELECT due_at-(SELECT simulation_time FROM clockgrove.partition_states)
      FROM clockgrove.partition_schedules WHERE status='pending' AND item::text LIKE '%${keeper}%'`);
    await advance("alone", Number(wait) / 60_000);
    const walked = await walks();
    expect(walked).toBeGreaterThan(0);

    // Spoken to on its way it stops where it is, though the pilot has a routine of its own.
    // A talk nobody ends lapses, five minutes after its last word.
    await act("back", "visitor.move", { exit: "south" });
    await act("again", "visitor.say", { text: "One more thing.", actorId: keeper });
    expect(await events("movement.interrupted")).toMatchObject([{ payload: { objectId: keeper } }]);
    await advance("lapsing", 4);
    expect(await walks()).toBe(walked);
    await advance("lapsed", 30);
    expect(await walks()).toBeGreaterThan(walked);
    await expectHistoryReplayInert(owner);
  });
}, 180_000);

it("fires a rule on what a visitor lights, and tells no rule what one finds", async () => {
  await runNativeWorldOwnerJourney("fixture+bell", async (owner) => {
    const { act, enter } = journey(owner);
    await enter();
    // What is sensed stays out of the command's own answer, which has only the gesture others see; the
    // rules hear of it without another act.
    const sense = async (key: string, action: object, seen: readonly object[] = []) => {
      const { events } = (await act(key, VISITOR_SENSE, { action }, RINGER)) as {
        events: { type: string; payload: unknown }[];
      };
      expect(events.map(({ type, payload }) => ({ type, payload }))).toEqual(seen);
    };
    const fired = () =>
      owner.sql(`SELECT coalesce(string_agg(disposition||' '||trigger_command_id,',' ORDER BY recorded_at),'')
        FROM clockgrove.rule_firings WHERE rule_id='beacon.flame-rain'`);
    await sense("feel", { kind: "touch" }, [{ type: "VisitorSpeech", payload: { kind: "emote" } }]);
    expect(await fired()).toBe("");
    await sense("light", { kind: "light", target: hammer });
    expect(await fired()).toBe("committed light");
    await sense("douse", { kind: "extinguish", target: hammer });
    expect(await fired()).toBe("committed light");

    const [partitionId, found] = (
      await owner.sql(`SELECT partition_id||' '||partition_sequence FROM clockgrove.events
        WHERE command_id='feel' AND event_type='${VISITOR_SENSE}' AND payload->>'kind'='discovered'`)
    ).split(" ") as [string, string];
    const at = { from: BigInt(found), to: BigInt(found) };
    const partition = {
      tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
      timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
      partitionId: decodeOpaqueId(partitionId, "PartitionId"),
    };
    const authorization = {
      tenantId: partition.tenantId,
      principalId: decodeOpaqueId(`system:world:${owner.scope.worldId}`, "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    await owner.withSqlClient(async (client) => {
      const read = (reads: "perceptions" | "recovery") =>
        new PostgreSqlRuleReplayReader(
          client,
          authorization,
          owner.scope.worldId,
          reads,
        ).readPartition(partition, at);
      expect(await read("recovery")).toMatchObject([{ payload: { kind: "discovered" } }]);
      expect((await read("perceptions")).map((event) => Object.keys(event).sort())).toEqual([
        ["eventId", "partitionSequence", "type"],
      ]);
      // The database itself withholds it: the projection rules read never carries a find.
      const given = await withClientTransaction(client, { authorization }, () =>
        client.query(
          "SELECT entry FROM clockgrove.perception_replay_positions($1,$2,$3,$4,$5,$5)",
          [partition.tenantId, owner.scope.worldId, partition.timelineId, partitionId, found],
        ),
      );
      expect(given.rows).toEqual([
        { entry: { partitionSequence: found, eventId: "feel:event:1", type: VISITOR_SENSE } },
      ]);
    });
    await expectHistoryReplayInert(owner);
  });
}, 180_000);
