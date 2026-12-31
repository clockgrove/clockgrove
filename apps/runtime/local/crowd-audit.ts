import assert from "node:assert/strict";
import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
  worldProvisioningCommandId,
} from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { physicalWorldState } from "@clockgrove/domain";
import { standingIn, visitorsOf } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { SceneFeedStart } from "../src/scene-perception-history.js";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "../test/trusted-context.js";
import type { visitorFixture } from "../test/visitor-fixture.js";
import { type DatabaseFixture, withClient } from "../test/world-fixture.js";

type World = Awaited<ReturnType<typeof visitorFixture>>;
type Actor = World["identity"];
type Answer = Awaited<ReturnType<World["submit"]>>;

const roomOf = ({ state }: SceneFeedStart, personaId: string) =>
  standingIn(visitorsOf(state).using(personaId)[0]);

interface Fact {
  sequence: number;
  key: string;
  id: string;
  type: string;
  principal: string;
  membership: string;
  persona: string;
  payload: {
    kind: string;
    spaceId: string;
    text: string;
    action: { objectId: string; recipient: { personaId: string } };
    fact: { action: string; by?: string; objectId?: string; gift?: { spaceId: string } };
  };
}

/** Check the isolated visitor fixture's scene feeds and command results against its journal. */
export async function createCrowdAudit(
  fixture: DatabaseFixture,
  world: World,
  actors: readonly Actor[],
) {
  const { sql, target, route, authorization } = world;
  const scope = { ...target, ...route };
  const answers = new Map<string, { actor: Actor; result: Answer }>();
  const rooms = new Map<string, string>();
  const held = new Map<string, string>();
  const { genesisCommandId, seedCommands } = world.provisioned.world.birth;
  const stages = [
    [genesisCommandId, "WorldGenesisCreated"],
    ...seedCommands.map((seed) => [seed.commandId, "WorldSeedCommandApplied"] as const),
    [`${genesisCommandId}:projection-verified`, "WorldProjectionVerified"],
    [`${genesisCommandId}:world-ready`, "WorldReady"],
  ] as const;
  const throughBirth = stages.length;
  const prefix = await sql(`SELECT command_id, event_type FROM clockgrove.events
    WHERE partition_sequence <= ${throughBirth} ORDER BY partition_sequence`);
  assert.equal(
    prefix,
    stages.map(([id, type]) => `${worldProvisioningCommandId(id)}|${type}`).join("\n"),
  );
  let through = throughBirth;

  function record(key: string, actor: Actor, result: Answer) {
    assert(!answers.has(key), key);
    assert.equal(result.commandId, key);
    assert.equal(result.outcome, "committed", key);
    // This workload moves empty-handed, so even a move has exactly one effect.
    assert.equal(result.events.length, 1, key);
    answers.set(key, { actor, result });
  }

  function observer(actor: Actor) {
    const { principalId, personaId } = actor;
    const context = constructTrustedExecutionContext({
      version: 1,
      ...target,
      spaceId: route.spaceId,
      ...actor,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "crowd",
      requestId: "crowd",
      codeVersion: "test",
      protocolVersion: 1,
    });
    let start: SceneFeedStart | undefined;
    return async (facts: Fact[]) => {
      let room = rooms.get(personaId);
      const expected: {
        sequence: number;
        spaceId: string;
        speech?: { kind: string; speakerPersonaId: string; text: string };
      }[] = [];
      for (const { type, sequence, payload, persona } of facts) {
        if (type === "VisitorTransition" && persona === personaId) room = payload.spaceId;
        if (type === "VisitorSpeech" && persona === personaId) {
          assert.equal(payload.spaceId, room, personaId);
        }
        if (type === "VisitorSpeech" && payload.spaceId === room) {
          expected.push({
            sequence,
            spaceId: room,
            speech: { kind: "say", speakerPersonaId: persona, text: payload.text },
          });
        }
        // Everyone else here sees a thing taken, dropped or given, and whoever accepts it is told too.
        if (
          type === "visitor.mobility" &&
          payload.spaceId === room &&
          (persona !== personaId || payload.kind === "give")
        )
          expected.push({ sequence, spaceId: room });
        // The rotation always drops the hammer in the hall before giving up ownership.
        if (
          type === "visitor.commons" &&
          payload.fact.action === "own-pass" &&
          payload.fact.by === "release" &&
          payload.fact.objectId === "beacon.hammer" &&
          room === "beacon.hall" &&
          persona !== personaId
        )
          expected.push({ sequence, spaceId: room });
        // An offer is seen by everyone here, the two it is between among them.
        if (type === "visitor.commons" && payload.fact.gift && payload.fact.gift.spaceId === room)
          expected.push({ sequence, spaceId: room });
      }
      await withClient(fixture.environment, async (client) => {
        const feed = await readScenePerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          context,
          {
            principalId,
            acknowledgedRevision: null,
            connectionVersion: 1,
            audience: {
              ...target,
              spaceId: route.spaceId,
              privacyClass: "public_scene",
              interest: { selection: null, conversation: false, operator: false },
            },
          },
          { describe: false, cues: [], ...(start ? { start, cursor: start.cursor } : {}) },
        );
        const actual = feed.frames.map((frame) => {
          assert(frame.type === "perception", `unexpected frame for ${personaId}: ${frame.type}`);
          const speech = "speech" in frame ? frame.speech : undefined;
          assert.equal(frame.modality, speech ? "sound" : "sight");
          assert.equal(frame.detailLevel, "full");
          return {
            sequence: Number(frame.cursor.split(".")[0]),
            spaceId: frame.spaceId,
            ...(speech && { speech }),
          };
        });
        assert.deepEqual(actual, expected, personaId);
        assert(feed.start);
        start = feed.start;
        if (!facts.length) {
          assert.equal(Number(start.cursor.split(".")[0]), throughBirth + actors.length);
          assert.equal(roomOf(start, personaId), "beacon.hall", personaId);
          return;
        }
        assert.equal(Number(start.cursor.split(".")[0]), through);
        assert.equal(roomOf(start, personaId), room, personaId);
        assert(room);
        rooms.set(personaId, room);
      });
    };
  }
  const observers = actors.map(observer);
  // Joins have completed. Bootstrap the real feed at that cut, before any speech.
  await Promise.all(observers.map((read) => read([])));

  async function drain() {
    const facts: Fact[] = JSON.parse(
      await sql(`
      SELECT coalesce(json_agg(json_build_object(
        'sequence',partition_sequence,'key',command_id,'id',event_id,'type',event_type,
        'principal',principal_id,'membership',attribution->>'worldMembershipId',
        'persona',attribution->>'personaId','payload',payload)
        ORDER BY partition_sequence),'[]')
      FROM clockgrove.events WHERE partition_sequence > ${through}`),
    );
    for (const fact of facts) {
      const { key, persona, payload, type } = fact;
      const answer = answers.get(key);
      assert(answer, key);
      const { actor, result } = answer;
      assert.equal(fact.sequence, ++through);
      assert.equal(fact.principal, actor.principalId, key);
      assert.equal(fact.membership, actor.worldMembershipId, key);
      assert.equal(persona, actor.personaId, key);
      const event = result.events[0]!;
      assert.equal(event.eventId, fact.id, key);
      assert.equal(event.partitionSequence, BigInt(through), key);
      assert.equal(event.type, type, key);
      assert.deepEqual(event.payload, payload, key);
      if (type !== "visitor.mobility") continue;
      const { objectId, recipient } = payload.action;
      if (payload.kind === "pickup") {
        assert(!held.has(objectId), key);
        held.set(objectId, persona);
      } else if (payload.kind === "give") {
        // The recipient's yes hands it over, from someone else's hands.
        assert.equal(recipient.personaId, persona, key);
        assert(held.has(objectId) && held.get(objectId) !== persona, key);
        held.set(objectId, persona);
      } else {
        assert.equal(payload.kind, "drop", key);
        assert.equal(held.get(objectId), persona, key);
        held.delete(objectId);
      }
      assert.equal(result.value.status, "committed");
      assert.deepEqual(result.value.inventory, inventory(persona), key);
    }
    assert.equal(through, throughBirth + answers.size);
    if (facts.length) await Promise.all(observers.map((read) => read(facts)));
  }

  function inventory(persona: string) {
    return [...held].flatMap(([object, holder]) => (holder === persona ? [object] : [])).sort();
  }

  async function finish() {
    await drain();
    // The fixture is isolated. Include orphan receipts and unexpected extra events.
    assert.equal(await sql(`SELECT count(*) FROM clockgrove.command_receipts`), String(through));
    assert.equal(
      await sql(`SELECT count(*) FROM clockgrove.events e
      JOIN clockgrove.command_receipts r USING (tenant_id,command_id)
      WHERE r.status='committed' AND r.canonical_event_ids=ARRAY[e.event_id]`),
      String(through),
    );
    await withClient(fixture.environment, async (client) => {
      const replay = await verifyPartitionReplay(authorization, scope, "exact", {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
      });
      assert.equal(replay.coveredPartitionSequence, BigInt(through));
      assert.deepEqual(replay.mismatches, []);
      const live = await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope);
      const visitors = visitorsOf(live.document.state);
      for (const { personaId } of actors)
        assert.deepEqual(
          visitors.heldBy([personaId]).map(({ objectId }) => objectId),
          inventory(personaId),
          personaId,
        );
      assert.deepEqual(
        physicalWorldState(replay.full.state),
        physicalWorldState(live.document.state),
      );
    });
  }
  return { record, drain, finish };
}
