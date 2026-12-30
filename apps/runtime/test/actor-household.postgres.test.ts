// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: Household facts and the speaker's relationship rank respect scope, authorization and
//   privacy ceilings
import { encodeCanonicalNode } from "@clockgrove/application";
import {
  type ActorHouseholdCursor,
  type ActorHouseholdView,
  type ContextInspection,
  decodeConversationSession,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/actor-household.postgres.test.ts";
const KEEPER = "fixture.keeper";
const COMPANION = "fixture.companion";
const DEPENDENT = "fixture.dependent";
const INSPECT = "runtime:world-inspect";

/** Pin two lexically tied memories and enough private edges for a second page. */
async function seedCognition(owner: NativeWorldOwner) {
  await owner.sql(`CREATE TEMP TABLE household_fixture AS
    SELECT tenant_id, world_id, timeline_id, command_id, simulation_time,
      attribution->>'authorityDecisionId' AS authority_decision_id,
      jsonb_build_object('ownerActorId', '${KEEPER}', 'epistemic', 'direct',
        'acquisition', 'direct-perception', 'policyVersion', 'fixture', 'modelVersion', 'none',
        'sources', jsonb_build_array(jsonb_build_object('kind', 'event', 'id', event_id, 'revision', 1))) AS provenance
      FROM clockgrove.events WHERE event_type = 'WorldGenesisCreated';

    INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id,
        actor_sequence, event_id, event_type, schema_version, simulation_time, privacy_class,
        payload, payload_hash, principal_id, command_id, authority_decision_id)
    SELECT birth.tenant_id, birth.world_id, birth.timeline_id, '${KEEPER}', sample.sequence,
        'test-event:' || sample.id, 'EpisodeRecorded', 2, birth.simulation_time, 'private_cognition',
        jsonb_build_object('episodeId', sample.id, 'label', 'direct', 'sourceEventType', 'movement.completed',
          'participants', jsonb_build_array('${KEEPER}', sample.subject),
          'place', jsonb_build_object('spaceId', '${owner.scope.spaceId}'), 'provenance', birth.provenance),
        'test-only', 'system:world:' || birth.world_id, birth.command_id, birth.authority_decision_id
      FROM household_fixture AS birth
      CROSS JOIN (VALUES (1, 'episode-a', '${DEPENDENT}'), (2, 'episode-z', '${COMPANION}'))
        AS sample(sequence, id, subject);

    INSERT INTO clockgrove.cognitive_search (tenant_id, world_id, timeline_id, actor_id,
        event_id, actor_sequence, source_kind, source_id, revision, epistemic, content, byte_length,
        source_hash, privacy_class, principal_id)
    SELECT tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind,
        source_id, revision, epistemic, content, byte_length, source_hash, 'private_cognition', principal_id
      FROM clockgrove.cognitive_search_journal WHERE event_id IN ('test-event:episode-a', 'test-event:episode-z');

    INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id,
        actor_sequence, event_id, event_type, schema_version, simulation_time, privacy_class,
        payload, payload_hash, principal_id, command_id, authority_decision_id)
    SELECT birth.tenant_id, birth.world_id, birth.timeline_id, '${KEEPER}', sample.sequence,
        'test-relationship:' || sample.sequence, 'RelationshipRevised', 1, birth.simulation_time,
        'private_cognition', jsonb_build_object('relationshipId', 'test-edge:' || least(sample.sequence,66),
          'cause', CASE sample.sequence WHEN 67 THEN 'death' WHEN 68 THEN 'decay' ELSE 'evidence' END,
          'fromActorId', '${KEEPER}', 'toActorId', sample.subject, 'type', sample.kind,
          'magnitude', sample.magnitude, 'revision', greatest(1,sample.sequence-65), 'provenance', birth.provenance),
        'test-only', 'system:world:' || birth.world_id, birth.command_id, birth.authority_decision_id
      FROM household_fixture AS birth
      CROSS JOIN (
        SELECT * FROM (VALUES (3, '${COMPANION}', 'familiarity', 2400),
          (4, '${COMPANION}', 'affection', 800), (5, '${DEPENDENT}', 'trust', 9500),
          (6, '${COMPANION}', 'fear', 9000))
          AS authored(sequence, subject, kind, magnitude)
        UNION ALL
        SELECT n, 'fixture.neighbour-' || n, 'trust', 1 FROM generate_series(7, 66) AS n
        UNION ALL SELECT n, 'fixture.neighbour-66', 'trust', 68-n FROM generate_series(67,68) AS n
      ) AS sample;

    INSERT INTO clockgrove.actor_relationships (tenant_id, world_id, timeline_id, actor_id,
        relationship_id, to_actor_id, relationship_type, revision, revision_event_id, magnitude,
        payload, principal_id)
    SELECT tenant_id, world_id, timeline_id, actor_id, payload->>'relationshipId',
        payload->>'toActorId', payload->>'type', (payload->>'revision')::integer, event_id, (payload->>'magnitude')::integer,
        payload, principal_id
      FROM clockgrove.cognitive_events WHERE event_type = 'RelationshipRevised' AND actor_sequence NOT IN (66,67);`);
}

it.skipIf(isNativeWorldOwnerChild())(
  "owns the household and ranking fixture",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference");
  },
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "ranks visible feelings and pages household facts without granting access",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, extra: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...extra });
      const household = (actorId = KEEPER, after?: ActorHouseholdCursor) =>
        post("/v1/runtime/actors/household", {
          actorId,
          ...(after === undefined ? {} : { after }),
        });
      const ceiling = (privateCognition: boolean, inspect: boolean) => {
        const classes = ["public_scene", "conversation", "operator_evidence"];
        if (privateCognition) classes.push("private_cognition");
        return owner.sql(`UPDATE clockgrove.world_memberships
        SET grants = ${inspect ? `array_append(array_remove(grants, '${INSPECT}'), '${INSPECT}')` : `array_remove(grants, '${INSPECT}')`},
          privacy_ceiling = '${JSON.stringify({ version: 1, allowedCategories: classes })}'
        WHERE principal_id = 'principal-runtime'`);
      };
      await seedCognition(owner);
      await ceiling(true, false);
      expect(await household()).toEqual({ status: 403, body: { error: "authorization_refused" } });
      await owner.sql(`UPDATE clockgrove.world_memberships
      SET grants = array_remove(grants, 'runtime:world-command') WHERE principal_id = 'principal-runtime'`);
      const denied = await owner.submit(
        advanceCommand(owner.world, "no-world-grant", 8_640_000_001n, null),
      );
      expect(denied).toEqual({
        status: 403,
        body: encodeCanonicalNode({
          commandId: "no-world-grant",
          outcome: "rejected",
          value: { status: "denied", reasonCode: "runtime-grant-missing" },
          events: [],
        }),
      });
      await ceiling(true, true);

      const privatePage = await household();
      expect(privatePage.status).toBe(200);
      const first = privatePage.body as ActorHouseholdView;
      expect(first.subjective).toBe("visible");
      expect(first.pageSize).toBe(64);
      expect(first.edges).toHaveLength(64);
      expect(first.next?.kind).toBe("subjective");
      const second = (await household(KEEPER, first.next ?? undefined)).body as ActorHouseholdView;
      expect(second.edges).toHaveLength(2);
      expect(second.next).toBeNull();
      const all = [...first.edges, ...second.edges];
      expect(new Set(all.map(({ edgeId }) => edgeId)).size).toBe(66);
      expect(all.filter(({ kind }) => kind === "subjective")).toContainEqual(
        expect.objectContaining({
          revisionEventId: "test-relationship:3",
          relationship: expect.objectContaining({ magnitude: 2400 }),
        }),
      );
      expect(all.find((edge) => edge.edgeId === "test-edge:66")).toMatchObject({
        revisionEventId: "test-relationship:68",
        observedDeathRevisionEventId: "test-relationship:67",
        relationship: { cause: "decay", magnitude: 0 },
      });
      const objective = all.filter(({ kind }) => kind === "objective");
      expect(objective).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "parent-of",
            from: KEEPER,
            to: DEPENDENT,
            evidence: expect.objectContaining({ eventType: "WorldGenesisCreated", role: "source" }),
          }),
          expect.objectContaining({
            type: "member-of",
            from: KEEPER,
            to: expect.stringMatching(/^household:[a-f0-9]{64}$/u),
          }),
        ]),
      );
      const dependent = (await household(DEPENDENT)).body as ActorHouseholdView;
      expect(
        dependent.edges
          .flatMap((edge) =>
            edge.kind === "objective" && edge.type === "parent-of" ? [edge.from] : [],
          )
          .sort(),
      ).toEqual([COMPANION, KEEPER]);

      await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants = array_append(array_remove(grants, 'runtime:world-observe'), 'runtime:world-observe')
        WHERE principal_id = 'principal-runtime'`);
      const opened = await post("/v1/runtime/conversations/create", { actorId: KEEPER });
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const session = decodeConversationSession(opened.body);
      const talk = (messageId: string) =>
        post("/v1/runtime/talk", { sessionId: session.sessionId, messageId, text: "movement" });
      const inspect = (turn: number) =>
        post("/v1/runtime/context/inspect", { sessionId: session.sessionId, turn });
      const ranks = (inspection: ContextInspection) =>
        inspection.manifest.entries.flatMap((entry) =>
          entry.rank === undefined ? [] : [{ sourceId: entry.sourceId, ...entry.rank }],
        );
      expect((await talk("rank-affection")).status).toBe(200);
      const inspected = await inspect(1);
      expect(inspected.status).toBe(200);
      const ranked = inspected.body as ContextInspection;
      const score = ranks(ranked)[0]?.score;
      expect(score).toBeGreaterThan(0);
      expect(ranks(ranked)).toEqual([
        { sourceId: "episode-z", relationship: 3200, score, position: 1 },
        { sourceId: "episode-a", relationship: 0, score, position: 2 },
      ]);
      expect(ranked.reassembledHash).toBe(ranked.manifest.manifestHash);

      await ceiling(false, true);
      expect(await household()).toEqual({
        status: 200,
        body: {
          version: 1,
          actorId: KEEPER,
          subjective: "withheld",
          pageSize: 64,
          next: null,
          edges: objective,
        },
      });
      expect((await inspect(1)).status).toBe(404);
      expect((await talk("rank-neutral")).status).toBe(200);
      const neutral = await inspect(2);
      expect(neutral.status).toBe(200);
      expect(ranks(neutral.body as ContextInspection)).toEqual([
        { sourceId: "episode-a", relationship: 0, score, position: 1 },
        { sourceId: "episode-z", relationship: 0, score, position: 2 },
      ]);
      expect(
        await owner.sql(`SELECT string_agg(decision || ':' || reason_code, ',' ORDER BY access_id)
      FROM clockgrove.inspector_accesses WHERE subject = 'actor-household' AND entry_id = '${KEEPER}'`),
      ).toBe("deny:runtime-grant-missing,allow:served,allow:served,allow:withheld");
      await ceiling(true, true);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author')`,
      );
      const { branchTimelineId } = await forkFixtureWorld(owner, "household-public-cut");
      await owner.sql(`INSERT INTO clockgrove.world_memberships
        SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${branchTimelineId}',
          'membership_id',membership_id || ':branch'))).* FROM clockgrove.world_memberships m
        WHERE timeline_id='${owner.scope.timelineId}'`);
      for (const privateCognition of [true, false]) {
        await ceiling(privateCognition, true);
        const branchHousehold = await owner.request("/v1/runtime/actors/household", {
          version: 1,
          ...owner.scope,
          timelineId: branchTimelineId,
          actorId: KEEPER,
        });
        expect(branchHousehold.status, JSON.stringify(branchHousehold.body)).toBe(200);
        const view = branchHousehold.body as ActorHouseholdView;
        expect(view.edges.filter(({ kind }) => kind === "objective")).toEqual(objective);
        expect(view.subjective).toBe(privateCognition ? "visible" : "withheld");
      }
    });
  },
  90_000,
);
