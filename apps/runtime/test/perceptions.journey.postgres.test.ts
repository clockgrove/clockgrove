// test-tier: 1
// test-seconds: 23.1
// test-claim: Each cognitive actor in an event's audience gets exactly one perception of it
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { readFile, writeFile } from "node:fs/promises";
import {
  beliefPolicyOf,
  computePayloadHash,
  decodeCanonicalNode,
  EpisodeRefusedError,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  perceptionPolicyOf,
  rebuildActorCognition,
  recordWorldPerceptions,
  relationshipPolicyOf,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  type CognitiveEventDraft,
  decodeConversationSession,
  decodeOpaqueId,
  decodePrivacyCeiling,
  decodeRecordedWhy,
} from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import {
  canonicalBytes,
  relationshipIdOf,
  relationshipRevisionId,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlPerceptionStore,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import { advanceCommand, connect } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

needsOwnDatabaseServer("it waits for a lock wait in pg_stat_activity");

// Issue 484 part 2: the world records what its cognitive actors perceive, after each commit.
const FILE = "apps/runtime/test/perceptions.journey.postgres.test.ts";
const childPack = isNativeWorldOwnerChild()
  ? (JSON.parse(process.env.CLOCKGROVE_WORLD_OWNER_FIXTURE ?? "{}") as { packName?: string })
      .packName
  : undefined;
const parent = !isNativeWorldOwnerChild();

const query = (owner: NativeWorldOwner) => new URLSearchParams(owner.scope).toString();
const settle = async (owner: NativeWorldOwner) =>
  (await owner.request(`/scene/perception-passes?${query(owner)}`, null)).body;
const revision = async (owner: NativeWorldOwner) =>
  BigInt(await owner.sql("SELECT revision::text FROM clockgrove.partition_states"));

/** A movement.start command; the movement completes inside it, with its events. */
async function walk(owner: NativeWorldOwner, key: string, objectId: string, at: bigint) {
  const command = {
    ...advanceCommand(owner.world, key, 0n, await revision(owner)),
    type: "movement.start",
    payload: {
      schemaVersion: 1,
      objectId,
      destination: {
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [at, at] },
      },
      unitsPerSecond: 1000n,
    },
  };
  expect((await owner.submit(command)).status).toBe(200);
  return command;
}

const perceptions = (owner: NativeWorldOwner, where: string) =>
  owner.sql(
    `SELECT coalesce(string_agg(actor_id || '/' || (payload->>'reasonCode') || '/' || (payload->>'detailLevel'), ' ' ORDER BY actor_id), '')
       FROM clockgrove.cognitive_events WHERE ${where}`,
  );
const fingerprint = (owner: NativeWorldOwner) =>
  owner.sql(
    `SELECT count(*) || '/' || md5(string_agg(actor_id || ':' || actor_sequence || ':' || event_id, ',' ORDER BY actor_id, actor_sequence))
       || '/' || (SELECT covered_sequence FROM clockgrove.perception_cursors)
       || '/' || (SELECT bool_and(top = n) FROM (SELECT max(actor_sequence) top, count(*) n FROM clockgrove.cognitive_events GROUP BY actor_id) s)
       || '/' || count(DISTINCT (actor_id, payload->>'sourceEventId')) FILTER (WHERE event_type <> 'RelationshipRevised')
     FROM clockgrove.cognitive_events`,
  );

/** The cognitive events of a `WHERE` clause, as the store's rows, in each actor's order. */
async function storedDrafts(owner: NativeWorldOwner, where: string) {
  return (
    JSON.parse(
      await owner.sql(
        `SELECT coalesce(json_agg(json_build_object('commandId', command_id, 'actorId', actor_id,
            'eventId', event_id, 'type', event_type, 'schemaVersion', schema_version,
            'simulationTime', simulation_time::text, 'privacyClass', privacy_class,
            'payloadHash', payload_hash, 'payload', payload) ORDER BY actor_id, actor_sequence), '[]')
           FROM clockgrove.cognitive_events WHERE ${where}`,
      ),
    ) as { commandId: string; simulationTime: string }[]
  ).map((row) => ({
    commandId: row.commandId,
    draft: { ...row, simulationTime: BigInt(row.simulationTime) } as unknown as CognitiveEventDraft,
  }));
}

/** The world's system principal and the fixture partition, as the perception pass writes. */
async function worldWriter(owner: NativeWorldOwner) {
  const worldId = decodeOpaqueId(owner.scope.worldId, "WorldId");
  const scope: WorldPartitionScope = {
    tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
    worldId,
    timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(
      await owner.sql("SELECT partition_id FROM clockgrove.perception_cursors"),
      "PartitionId",
    ),
  };
  const authorization = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
  };
  return { scope, authorization };
}

// The two worlds' children each own their cluster and runtime, so they run side by side (issue 632).
it.skipIf(!parent).concurrent(
  "records perceptions of the fixture world",
  () =>
    runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      timeoutMs: 480_000,
      // The member configures the keeper's perception activation.
      prepare: async (fixture) => {
        const { truthOf } = await import("./world-fixture.js");
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
            SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe', 'runtime:world-command'])),
                privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
        );
      },
    }),
  540_000,
);
it.skipIf(!parent).concurrent(
  "records none in the playground world",
  () => runNativeWorldOwnerProcess(FILE, "playground", { timeoutMs: 240_000 }),
  300_000,
);

// The keeper walks away, out of the sight range (20000) of the others, who then move; it walks back
// and the companion moves once more. Rows are in the order the events were committed.
const FIXTURE = "fixture/reference";
const fixtureIt = it.skipIf(childPack !== FIXTURE);
let later: Awaited<ReturnType<typeof walk>>;

/**
 * The fixture world's tests share one runtime (issue 632), in order, each starting where the last
 * left the world, as they did over its storage and database when each started its own.
 */
function sharedNativeWorldOwner() {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = (_owner: NativeWorldOwner) => {};
  const owner = new Promise<NativeWorldOwner>((resolve) => {
    started = resolve;
  });
  const done = withNativeWorldOwner(async (running) => {
    started(running);
    await released;
  });
  const stopped = done.then(() => {
    throw new Error("the fixture world's runtime stopped");
  });
  return {
    owner: Promise.race([owner, stopped]),
    close: async () => {
      release();
      await done;
    },
  };
}
let fixtureOwner: ReturnType<typeof sharedNativeWorldOwner> | undefined;
beforeAll(() => {
  if (childPack === FIXTURE) fixtureOwner = sharedNativeWorldOwner();
});
afterAll(() => fixtureOwner?.close());
async function withFixtureOwner(operation: (owner: NativeWorldOwner) => Promise<void>) {
  if (fixtureOwner === undefined) throw new Error("the fixture world's runtime is not started");
  await operation(await fixtureOwner.owner);
}

fixtureIt(
  "gives each cognitive actor in an event's audience exactly one perception of it",
  async () => {
    await withFixtureOwner(async (owner) => {
      await walk(owner, "m1", "fixture.keeper", 60_000n);
      await walk(owner, "m2", "fixture.companion", 9_500n);
      await walk(owner, "m3", "fixture.keeper", 9_000n);
      later = await walk(owner, "m4", "fixture.companion", 9_100n);
      expect(await settle(owner)).toEqual({ started: 4, settled: 4 });
      // 57 perceptions of 57 distinct experiences, and 4 relationship revisions (issue 542): the
      // keeper and the companion each see the other arrive, which moves trust and familiarity.
      expect(await fingerprint(owner)).toMatch(/^61\/\w+\/44\/true\/57$/u);
      // The keeper's own movement.started: the keeper is the event's actor, the others are in the space
      // and in range; the dependent is privacy-reduced and learns neither who nor what.
      expect(await perceptions(owner, "payload->>'sourceEventId' = 'm1:event:0'")).toBe(
        "fixture.companion/space-contents/full fixture.dependent/space-contents/reduced fixture.keeper/event-actor/full",
      );
      expect(
        await owner.sql(
          `SELECT string_agg(actor_id || ':' || schema_version || ':' || privacy_class || ':' || principal_id || ':'
              || (payload->>'modality') || ':' || (payload->>'sourceRevision') || ':' || (payload->>'resolverVersion')
              || ':' || ((payload->'perceived') ? 'actorId') || ':' || ((payload->'perceived') ? 'targetId'),
              ' ' ORDER BY actor_id)
             FROM clockgrove.cognitive_events WHERE payload->>'sourceEventId' = 'm1:event:0'`,
        ),
      ).toBe(
        `fixture.companion:2:private_cognition:system:world:${owner.scope.worldId}:sight:1:clockgrove-audience-resolver@3:true:false ` +
          `fixture.dependent:2:private_cognition:system:world:${owner.scope.worldId}:sight:1:clockgrove-audience-resolver@3:false:false ` +
          `fixture.keeper:2:private_cognition:system:world:${owner.scope.worldId}:sight:1:clockgrove-audience-resolver@3:true:false`,
      );
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.cognitive_events WHERE actor_id NOT IN
             ('fixture.companion', 'fixture.dependent', 'fixture.keeper')`,
        ),
      ).toBe("0");
    });
  },
  240_000,
);

fixtureIt(
  "gives an actor that comes into range no perception of what happened before",
  async () => {
    await withFixtureOwner(async (owner) => {
      // While the keeper was 60000 away the companion's walk was seen by the dependent only.
      expect(await perceptions(owner, "payload->>'sourceEventId' = 'm2:event:0'")).toBe(
        "fixture.companion/event-actor/full fixture.dependent/space-contents/reduced",
      );
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.cognitive_events WHERE actor_id = 'fixture.keeper' AND payload->>'sourceEventId' LIKE 'm2:event:%'",
        ),
      ).toBe("0");
      // The walk back ends in range: that event, and the companion's later walk, are the keeper's.
      expect(await perceptions(owner, "payload->>'sourceEventId' = 'm3:event:14'")).toBe(
        "fixture.companion/space-contents/full fixture.dependent/space-contents/reduced fixture.keeper/event-actor/full",
      );
      expect(
        await owner.sql(
          `SELECT string_agg(payload->>'sourceEventId' || '=' || (payload->>'reasonCode'), ' ' ORDER BY actor_sequence)
             FROM clockgrove.cognitive_events WHERE actor_id = 'fixture.keeper' AND payload->>'sourceEventId' LIKE 'm4:event:%'`,
        ),
      ).toBe(
        "m4:event:0=space-contents m4:event:2=space-contents m4:event:3=space-contents m4:event:4=space-contents m4:event:5=space-contents",
      );
    });
  },
  240_000,
);

fixtureIt(
  "leaves the perceptions unchanged by a retried command and by batches delivered again or late",
  async () => {
    await withFixtureOwner(async (owner) => {
      const before = await fingerprint(owner);
      expect(before).toMatch(/^61\/\w+\/44\/true\/57$/u);
      expect((await owner.submit(later)).status).toBe(200);
      await settle(owner);
      expect(await fingerprint(owner)).toBe(before);

      const drafts = (commandId: string) => storedDrafts(owner, `command_id = '${commandId}'`);
      const { scope, authorization } = await worldWriter(owner);
      const client = connect(owner.fixture.environment);
      try {
        const store = new PostgreSqlPerceptionStore(client);
        const [first, last] = [await drafts("m1"), await drafts("m4")];
        expect(first).toHaveLength(16);
        // An earlier batch delivered late: the cursor stands past it.
        expect(await store.record(authorization, scope, 0n, 10n, first)).toBe("moved");
        expect(await fingerprint(owner)).toBe(before);
        // Batches recorded already, delivered again and in reverse order at the cursor.
        expect(
          await store.record(authorization, scope, 44n, 44n, [...last, ...first.reverse()]),
        ).toBe("recorded");
        expect(await fingerprint(owner)).toBe(before);
      } finally {
        await client.close();
      }
    });
  },
  240_000,
);

fixtureIt(
  "records the perceptions of a gap once when cognition fails and recovers",
  async () => {
    await withFixtureOwner(async (owner) => {
      await owner.reset();
      const fault = (on: boolean) =>
        owner.request(`/scene/perception-fault?${query(owner)}&on=${on}`, null);
      await fault(true);
      const start = await revision(owner);
      await walk(owner, "g1", "fixture.keeper", 9_000n);
      await settle(owner);
      expect(await revision(owner)).toBeGreaterThan(start);
      expect(
        await owner.sql(
          "SELECT (SELECT count(*) FROM clockgrove.cognitive_events) || '/' || (SELECT count(*) FROM clockgrove.perception_cursors)",
        ),
      ).toBe("0/0");
      await fault(false);
      await walk(owner, "g2", "fixture.companion", 9_100n);
      await settle(owner);
      const perceived = (command: string) =>
        owner.sql(
          `SELECT string_agg(event_id, ' ' ORDER BY journal_position) FROM clockgrove.events
            WHERE command_id = '${command}' AND event_type LIKE 'movement.%'`,
        );
      const recorded = (command: string, actor: string) =>
        owner.sql(
          `SELECT string_agg(payload->>'sourceEventId', ' ' ORDER BY simulation_time, payload->>'sourceEventId')
             FROM clockgrove.cognitive_events WHERE command_id = '${command}' AND actor_id = '${actor}'`,
        );
      expect(await recorded("g1", "fixture.keeper")).toBe(await perceived("g1"));
      expect(await recorded("g2", "fixture.companion")).toBe(await perceived("g2"));
      expect(await fingerprint(owner)).toMatch(/^\d+\/\w+\/\d+\/true\/\d+$/u);
      expect(
        await owner.sql(
          `SELECT (SELECT count(*) FROM clockgrove.cognitive_events WHERE event_type <> 'RelationshipRevised')
                  = (SELECT count(DISTINCT (actor_id, payload->>'sourceEventId')) FROM clockgrove.cognitive_events WHERE event_type <> 'RelationshipRevised')
             AND (SELECT covered_sequence FROM clockgrove.perception_cursors) = (SELECT max(partition_sequence) FROM clockgrove.events)`,
        ),
      ).toBe("t");
    });
  },
  240_000,
);

fixtureIt(
  "wakes the actor once, with reason perception, for each perception its configuration matches",
  async () => {
    await withFixtureOwner(async (owner) => {
      const member = "local-reader-session";
      const post = async (op: string, fields: object) => {
        const response = await owner.request(
          `/v1/runtime/activations/${op}`,
          { version: 1, scope: owner.scope, actorId: "fixture.keeper", ...fields },
          member,
        );
        expect(response.status).toBe(200);
        return response.body as { activations: unknown[] };
      };
      const created = await owner.request(
        "/v1/runtime/conversations/create",
        { version: 1, ...owner.scope, actorId: "fixture.keeper" },
        member,
      );
      expect(created.body).not.toHaveProperty("error");
      const { sessionId } = decodeConversationSession(created.body);
      // Only the start of a walk the keeper sees wakes it, not the other movement events it perceives.
      await post("configure", {
        configuration: {
          id: "seen-walk",
          sessionId,
          kind: "perception",
          eventType: "movement.started",
          nextWakeAt: null,
          intervalMs: null,
          input: "Consider what you saw",
          priority: 1,
          enabled: true,
          compiledRoutine: "escalate",
        },
        policy: { allowModel: true, modelBudget: 10 },
      });
      const first = await walk(owner, "w1", "fixture.companion", 9_200n);
      await settle(owner);
      const perceptionOf = (command: string) =>
        owner.sql(
          `SELECT event_id FROM clockgrove.cognitive_events WHERE actor_id = 'fixture.keeper'
             AND payload->>'sourceEventId' = '${command}:event:0' AND payload->>'sourceEventType' = 'movement.started'`,
        );
      const w1 = await perceptionOf("w1");
      const woken = () =>
        owner.sql(
          `SELECT coalesce(string_agg(reason::text || '|' || causal_root || '|' || evidence, ' ' ORDER BY causal_root), '')
             FROM clockgrove.actor_activations`,
        );
      const wake = (id: string) =>
        `{"kind": "perception", "perceptionId": "${id}"}|${id}|perception:${id}`;
      // The hint arms the keeper's prompt check one second ahead; the test's clock passes it.
      const wokenOnClock = async () => {
        await owner.clock.advance(1_000);
        return woken();
      };
      await expect.poll(wokenOnClock, { timeout: 60_000 }).toBe(wake(w1));
      expect((await post("inspect", {})).activations).toEqual([
        expect.objectContaining({
          configurationId: "seen-walk",
          causalRoot: w1,
          reason: { kind: "perception", perceptionId: w1 },
        }),
      ]);
      // The same command delivered again records no perception and wakes nothing more; a later walk
      // wakes the keeper once for its own perception.
      expect((await owner.submit(first)).status).toBe(200);
      await walk(owner, "w2", "fixture.companion", 9_400n);
      await settle(owner);
      const w2 = await perceptionOf("w2");
      await expect
        .poll(wokenOnClock, { timeout: 60_000 })
        .toBe([w1, w2].sort().map(wake).join(" "));
    });
  },
  240_000,
);

fixtureIt(
  "wakes the actor for a perception configuration that names no event type",
  async () => {
    await withFixtureOwner(async (owner) => {
      const member = "local-reader-session";
      const created = await owner.request(
        "/v1/runtime/conversations/create",
        { version: 1, ...owner.scope, actorId: "fixture.dependent" },
        member,
      );
      const { sessionId } = decodeConversationSession(created.body);
      const configured = await owner.request(
        "/v1/runtime/activations/configure",
        {
          version: 1,
          scope: owner.scope,
          actorId: "fixture.dependent",
          configuration: {
            id: "seen-anything",
            sessionId,
            kind: "perception",
            nextWakeAt: null,
            intervalMs: null,
            input: "Consider what you saw",
            priority: 1,
            enabled: true,
            compiledRoutine: "escalate",
          },
          policy: { allowModel: true, modelBudget: 10 },
        },
        member,
      );
      expect(configured.status).toBe(200);
      await walk(owner, "u1", "fixture.companion", 9_300n);
      await settle(owner);
      // The dependent has no other configuration, so only the unscoped one arms its poll; it wakes the dependent, with reason perception.
      await expect
        .poll(
          async () => {
            // Its prompt check is armed one second ahead; the test's clock passes it.
            await owner.clock.advance(1_000);
            return owner.sql(
              `SELECT count(*) > 0 AND bool_and(reason->>'kind' = 'perception')
                 FROM clockgrove.actor_activations WHERE actor_id = 'fixture.dependent'`,
            );
          },
          { timeout: 60_000 },
        )
        .toBe("t");
    });
  },
  240_000,
);

// Issue 484 part 4: the perceptions that matter become attributed episodes.
const KEEPER = "fixture.keeper";
let meal = { perception: "", source: "" };

/** A row's draft with its payload changed, its hash resealed and its event ID the episode's. */
function variant(
  row: { commandId: string; draft: CognitiveEventDraft },
  change: (payload: Record<string, unknown>) => Record<string, unknown>,
) {
  const payload = change(structuredClone(row.draft.payload) as Record<string, unknown>);
  const subject = (payload.episodeId ?? payload.perceptionId) as string;
  return {
    commandId: row.commandId,
    draft: {
      ...row.draft,
      eventId: decodeOpaqueId(subject, "EventId"),
      payload,
      payloadHash: computePayloadHash(payload),
    },
  };
}

fixtureIt(
  "forms one direct episode when the keeper eats from the snack dish, and none below the threshold",
  async () => {
    await withFixtureOwner(async (owner) => {
      const ate = () =>
        owner.sql(
          `SELECT coalesce(min(event_id), '') FROM clockgrove.cognitive_events
            WHERE actor_id = '${KEEPER}' AND event_type = 'PerceptionRecorded'
              AND payload->>'sourceEventType' = 'resource.consumed'
              AND payload->'perceived'->>'actorId' = '${KEEPER}'
              AND payload->'perceived'->>'targetId' = 'fixture.snack-dish'`,
        );
      // The household fills the dish; the keeper grows hungry and eats.
      let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
      for (let step = 0; (await ate()) === "" && step < 40; step += 1) {
        at += 43_200_000n;
        const advanced = await owner.submit(advanceCommand(owner.world, `eat-${step}`, at, null));
        expect(advanced.status).toBe(200);
        await settle(owner);
      }
      const perception = await ate();
      expect(perception).toMatch(/^perception:/u);
      const source = await owner.sql(
        `SELECT payload->>'sourceEventId' FROM clockgrove.cognitive_events WHERE event_id = '${perception}'`,
      );
      expect(
        await owner.sql(`SELECT event_type FROM clockgrove.events WHERE event_id = '${source}'`),
      ).toBe("resource.consumed");
      meal = { perception, source };
      const episodes = JSON.parse(
        await owner.sql(
          `SELECT coalesce(json_agg(payload ORDER BY actor_sequence), '[]') FROM clockgrove.cognitive_events
            WHERE actor_id = '${KEEPER}' AND event_type = 'EpisodeRecorded' AND schema_version = 2
              AND payload->>'sourceEventId' = '${source}'`,
        ),
      );
      expect(episodes).toEqual([
        expect.objectContaining({
          label: "direct",
          perceptionIds: [perception],
          sourceEventId: source,
          sourceEventType: "resource.consumed",
          // resource.consumed weighs 3 and the eater, the event's actor, adds 2: 5, over 4.
          salience: {
            policyVersion: "clockgrove-salience@2",
            score: 5,
            threshold: 4,
            reason: "participant",
          },
          participants: [KEEPER, "fixture.snack-dish"],
          provenance: {
            ownerActorId: KEEPER,
            sources: [
              { kind: "perception", id: perception, revision: expect.any(Number) },
              { kind: "event", id: source, revision: expect.any(Number) },
            ],
            acquisition: "direct-perception",
            epistemic: "direct",
            policyVersion: "clockgrove-salience@2",
            modelVersion: "none",
          },
        }),
      ]);
      // Routine walking and witnesses stay below four. Only the walker's firsthand shelter arrival scores four.
      expect(
        await owner.sql(
          `SELECT (SELECT count(*) > 0 FROM clockgrove.cognitive_events WHERE event_type = 'PerceptionRecorded'
                    AND actor_id = '${KEEPER}' AND payload->>'sourceEventType' LIKE 'movement.%' AND payload->'perceived'->>'targetId' IS NULL)
             || '/' || (SELECT bool_and((p.payload->>'sourceEventType' = 'movement.completed' AND p.payload->>'reasonCode' = 'event-actor'
                           AND p.actor_id = p.payload->'perceived'->>'actorId' AND p.payload->'perceived'->>'targetId' = 'fixture.porch'
                           AND p.payload->>'detailLevel' = 'full' AND e.payload->'salience'->>'score' = '4') IS TRUE)
                     FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e
                       ON e.event_type = 'EpisodeRecorded' AND e.payload->'perceptionIds' ? p.event_id
                    WHERE p.event_type = 'PerceptionRecorded'
                      AND (p.payload->>'sourceEventType' LIKE 'movement.%' OR p.payload->>'reasonCode' NOT IN ('event-actor', 'direct-target')))
             || '/' || (SELECT bool_and((payload->'salience'->>'score')::int >= 4) FROM clockgrove.cognitive_events
                    WHERE event_type = 'EpisodeRecorded')`,
        ),
      ).toBe("true/true/true");

      // Issue 498: the meal's episode forms the keeper's first belief that the dish relieves its hunger.
      const [episode] = episodes as { episodeId: string }[];
      const belief = (where: string) =>
        owner.sql(
          `SELECT coalesce(json_agg(json_build_object('eventId', event_id, 'version', schema_version,
              'principal', principal_id, 'command', command_id, 'payload', payload) ORDER BY actor_sequence), '[]')
             FROM clockgrove.cognitive_events
            WHERE actor_id = '${KEEPER}' AND event_type = 'BeliefRevised' AND ${where}`,
        );
      const [formed] = JSON.parse(await belief(`payload->>'episodeId' = '${episode?.episodeId}'`));
      const mealCommand = await owner.sql(
        `SELECT command_id FROM clockgrove.events WHERE event_id = '${source}'`,
      );
      expect(formed).toEqual({
        eventId: expect.stringMatching(/^belief-revision:[0-9a-f]{64}$/u),
        version: 2,
        principal: `system:world:${owner.scope.worldId}`,
        command: mealCommand,
        payload: expect.objectContaining({
          beliefId: expect.stringMatching(/^belief:[0-9a-f]{64}$/u),
          proposition: {
            subject: "fixture.snack-dish",
            relation: "relieves-hunger",
            object: KEEPER,
          },
          revision: 1,
          previousRevisionId: null,
          confidence: 7500,
          status: "active",
          evidence: "supports",
          episodeId: episode?.episodeId,
        }),
      });
      // The projection holds each belief's latest revision, equal to its journal row.
      const projected = () =>
        owner.sql(
          `SELECT string_agg(b.belief_id || '@' || b.revision || '/' || b.principal_id || '/'
                    || (b.payload = e.payload AND b.confidence = (e.payload->>'confidence')::int), ' ' ORDER BY b.belief_id)
             FROM clockgrove.actor_beliefs b JOIN clockgrove.cognitive_events e ON e.event_id = b.revision_event_id
            WHERE b.actor_id = '${KEEPER}'
              AND b.revision = (SELECT max((r.payload->>'revision')::int) FROM clockgrove.cognitive_events r
                                 WHERE r.event_type = 'BeliefRevised' AND r.payload->>'beliefId' = b.belief_id)`,
        );
      const latest = await projected();
      expect(latest).toContain(`${formed.payload.beliefId}@`);
      expect(latest).toMatch(
        new RegExp(`^(\\S+@\\d+/system:world:${owner.scope.worldId}/true ?)+$`, "u"),
      );
      expect(
        await owner.sql(
          `SELECT (SELECT count(*) FROM clockgrove.actor_beliefs) || '/' || count(DISTINCT payload->>'beliefId')
             FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised'`,
        ),
      ).toMatch(/^(\d+)\/\1$/u);
      // Issue 486: the episode and the belief revision each have one search row, rendered from it.
      expect(
        JSON.parse(
          await owner.sql(
            `SELECT json_agg(json_build_object('kind', source_kind, 'id', source_id, 'revision', revision,
                'epistemic', epistemic, 'principal', principal_id, 'content', content) ORDER BY source_kind)
               FROM clockgrove.cognitive_search WHERE actor_id = '${KEEPER}'
                AND source_id IN ('${episode?.episodeId}', '${formed.payload.beliefId}')`,
          ),
        ),
      ).toEqual([
        {
          kind: "belief",
          id: formed.payload.beliefId,
          revision: 1,
          epistemic: "direct",
          principal: `system:world:${owner.scope.worldId}`,
          content:
            "belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500)",
        },
        {
          kind: "episode",
          id: episode?.episodeId,
          revision: 1,
          epistemic: "direct",
          principal: `system:world:${owner.scope.worldId}`,
          content:
            "episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood",
        },
      ]);

      // The meal's batch delivered again at the cursor, and late behind it: the same revisions with
      // the same IDs, the same projection, and each actor's sequence still contiguous from 1.
      const { scope, authorization } = await worldWriter(owner);
      const client = connect(owner.fixture.environment);
      try {
        const store = new PostgreSqlPerceptionStore(client);
        const stable = await fingerprint(owner);
        const batch = await storedDrafts(owner, `command_id = '${mealCommand}'`);
        expect(batch.some(({ draft }) => draft.type === "BeliefRevised")).toBe(true);
        const cursor = BigInt(
          await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors"),
        );
        expect(await store.record(authorization, scope, 0n, 1n, batch)).toBe("moved");
        expect(await store.record(authorization, scope, cursor, cursor, batch.reverse())).toBe(
          "recorded",
        );
        expect(await fingerprint(owner)).toBe(stable);
        expect(stable).toMatch(/^\d+\/\w+\/\d+\/true\/\d+$/u);
        expect(await projected()).toBe(latest);

        // New perceptions, the first named twice by one reference, as overlapping slices of a retry
        // give it: each is recorded once, and no sequence number is skipped.
        const seen = batch.find(
          ({ draft }) => draft.type === "PerceptionRecorded" && draft.actorId !== KEEPER,
        )!;
        const [one, two] = ["perception:one", "perception:two"].map((perceptionId) =>
          variant(seen, (payload) => ({ ...payload, perceptionId })),
        );
        const top = `SELECT max(actor_sequence) FROM clockgrove.cognitive_events
                      WHERE actor_id = '${seen.draft.actorId}'`;
        const last = Number(await owner.sql(top));
        expect(await store.record(authorization, scope, cursor, cursor, [one!, one!, two!])).toBe(
          "recorded",
        );
        expect(Number(await owner.sql(top))).toBe(last + 2);
        expect(await fingerprint(owner)).toMatch(/^\d+\/\w+\/\d+\/true\/\d+$/u);

        // A second proposal for the same experience, as stored or under another ID, links to the first.
        const [stored] = await storedDrafts(
          owner,
          `event_type = 'EpisodeRecorded' AND payload->>'sourceEventId' = '${source}'`,
        );
        if (stored === undefined) throw new Error("episode missing");
        const count = () => owner.sql("SELECT count(*) FROM clockgrove.cognitive_events");
        const before = await count();
        const linked = { status: "linked", episodeId: stored.draft.eventId };
        expect(await store.proposeEpisode(authorization, scope, stored)).toEqual(linked);
        expect(
          await store.proposeEpisode(
            authorization,
            scope,
            variant(stored, (payload) => ({ ...payload, episodeId: "episode:again" })),
          ),
        ).toEqual(linked);
        expect(await count()).toBe(before);
      } finally {
        await client.close();
      }
    });
  },
  240_000,
);

/** A pack policy resource of the fixture world, as installed. */
async function fixturePolicy(name: string, id: string) {
  return {
    id,
    version: 1,
    value: JSON.parse(
      await readFile(
        new URL(
          `../../../worlds/fixture/reference/resources/policies/${name}.json`,
          import.meta.url,
        ),
        "utf8",
      ),
    ) as unknown,
  };
}

/** Each current-relationship row against its edge's latest journal revision, and the counts. */
const relationshipRows = (owner: NativeWorldOwner) =>
  owner.sql(
    `SELECT coalesce(string_agg(r.relationship_id || '@' || r.revision || '/' || r.principal_id || '/'
              || (r.payload = e.payload AND r.magnitude = (e.payload->>'magnitude')::int
                  AND r.revision = (SELECT max((l.payload->>'revision')::int) FROM clockgrove.cognitive_events l
                                     WHERE l.event_type = 'RelationshipRevised'
                                       AND l.payload->>'relationshipId' = r.relationship_id)),
              ' ' ORDER BY r.actor_id, r.relationship_id), '')
       || '|' || (SELECT count(*) FROM clockgrove.actor_relationships)
       || '/' || (SELECT count(DISTINCT payload->>'relationshipId') FROM clockgrove.cognitive_events
                   WHERE event_type = 'RelationshipRevised')
       FROM clockgrove.actor_relationships r JOIN clockgrove.cognitive_events e ON e.event_id = r.revision_event_id`,
  );

// Issue 542: the keeper's relationships toward the dependent it sees arrive are revised in the pass
// that records the perception, once, with their current-relationship rows.
fixtureIt(
  "revises the keeper's relationship toward an arriving neighbour once, however its perception is redelivered",
  async () => {
    await withFixtureOwner(async (owner) => {
      // The dependent walks to the trash front, in the keeper's sight, as in familiar-neighbour.
      const visit = {
        ...advanceCommand(owner.world, "visit", 0n, await revision(owner)),
        type: "movement.start",
        payload: {
          schemaVersion: 1,
          objectId: "fixture.dependent",
          destination: { kind: "anchor", anchorId: "trash-front", graphVersion: 1 },
          unitsPerSecond: 1000n,
        },
      };
      expect((await owner.submit(visit)).status).toBe(200);
      await settle(owner);
      const revised = JSON.parse(
        await owner.sql(
          `SELECT coalesce(json_agg(json_build_object('eventId', event_id, 'version', schema_version,
              'principal', principal_id, 'command', command_id, 'payload', payload) ORDER BY actor_sequence), '[]')
             FROM clockgrove.cognitive_events
            WHERE actor_id = '${KEEPER}' AND event_type = 'RelationshipRevised' AND command_id = '${visit.commandId}'
              AND payload->'evidence'->>'kind' = 'presence'`,
        ),
      ) as {
        eventId: string;
        version: number;
        principal: string;
        command: string;
        payload: Record<string, unknown> & { evidence: { perceptionId: string } };
      }[];
      // Presence moves trust (+100) and familiarity (+500) under the fixture's policy.
      expect(revised.map(({ payload }) => payload.type).sort()).toEqual(["familiarity", "trust"]);
      for (const row of revised) {
        expect(row).toEqual({
          eventId: expect.stringMatching(/^relationship-revision:[0-9a-f]{64}$/u),
          version: 1,
          principal: `system:world:${owner.scope.worldId}`,
          command: visit.commandId,
          payload: expect.objectContaining({
            relationshipId: expect.stringMatching(/^relationship:[0-9a-f]{64}$/u),
            fromActorId: KEEPER,
            toActorId: "fixture.dependent",
            cause: "evidence",
            evidence: expect.objectContaining({ kind: "presence" }),
          }),
        });
        // Its evidence is the keeper's own full perception of the arrival, recorded in the same pass.
        expect(
          await owner.sql(
            `SELECT actor_id || '/' || (payload->>'detailLevel') || '/' || (payload->>'sourceEventType') || '/' || command_id
               FROM clockgrove.cognitive_events WHERE event_id = '${row.payload.evidence.perceptionId}'`,
          ),
        ).toBe(`${KEEPER}/full/movement.completed/${visit.commandId}`);
      }
      const rows = await relationshipRows(owner);
      expect(rows).toMatch(
        new RegExp(`^(\\S+@\\d+/system:world:${owner.scope.worldId}/true ?)+\\|(\\d+)/\\2$`, "u"),
      );

      // A read gets the keeper's relationships from its current rows, without folding its stream.
      const { scope, authorization } = await worldWriter(owner);
      const client = connect(owner.fixture.environment);
      try {
        const store = new PostgreSqlPerceptionStore(client);
        const held = await store.actorRelationships(
          {
            ...authorization,
            privacyCeiling: decodePrivacyCeiling({
              version: 1,
              allowedCategories: ["private_cognition"],
            }),
          },
          scope,
          KEEPER,
        );
        expect(held).toEqual(
          JSON.parse(
            await owner.sql(
              `SELECT json_agg(payload ORDER BY relationship_id) FROM clockgrove.actor_relationships
                WHERE actor_id = '${KEEPER}'`,
            ),
          ),
        );
        expect(held.map((payload) => payload.relationshipId)).toEqual(
          expect.arrayContaining(revised.map(({ payload }) => payload.relationshipId)),
        );
        // Without private_cognition the same read sees none.
        expect(await store.actorRelationships(authorization, scope, KEEPER)).toEqual([]);

        // The visit's batch delivered late (the cursor moved on) and again at the cursor in reverse
        // order: no second revision, the same IDs and sequences, the same current rows.
        const stable = await fingerprint(owner);
        const batch = await storedDrafts(owner, `command_id = '${visit.commandId}'`);
        expect(batch.some(({ draft }) => draft.type === "RelationshipRevised")).toBe(true);
        const cursor = BigInt(
          await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors"),
        );
        expect(await store.record(authorization, scope, 0n, 1n, batch)).toBe("moved");
        expect(await store.record(authorization, scope, cursor, cursor, batch.reverse())).toBe(
          "recorded",
        );
        expect(await fingerprint(owner)).toBe(stable);
        expect(await relationshipRows(owner)).toBe(rows);

        // The visit's perceptions offered to the pass again at the cursor, last first: the pass reads
        // the edges' stored history, finds the revisions that already cite them, and records nothing.
        const policy = perceptionPolicyOf([
          await fixturePolicy("perception", "fixture.perception"),
        ]);
        if (policy === undefined) throw new Error("perception policy missing");
        const relationships = relationshipPolicyOf([
          await fixturePolicy("relationship", "fixture.relationship"),
        ]);
        const perceived = batch
          .filter(({ draft }) => draft.type === "PerceptionRecorded")
          .map((row) => ({ ...row, seekingFood: null }));
        const ports = {
          store,
          snapshots: new PostgreSqlSnapshotStore(client),
          artifacts: new PostgreSqlArtifactStore(client),
          birth: new PostgreSqlWorldProvisioningStore(client),
          decodeResource,
          events: new JournalRangeReader(
            new PostgreSqlJournalRangeSource(client, authorization),
            JOURNAL_EVENT_REGISTRY,
          ),
        };
        const end = {
          simulationTime: Math.max(...revised.map(({ payload }) => Number(payload.simulationTime))),
          commandId: visit.commandId,
        };
        const again = await recordWorldPerceptions(
          authorization,
          scope,
          policy,
          { from: cursor, to: cursor, perceptions: perceived, end },
          ports,
          { relationships },
        );
        expect(again.recorded).toBe(perceived.length);
        expect(await fingerprint(owner)).toBe(stable);
        expect(await relationshipRows(owner)).toBe(rows);
      } finally {
        await client.close();
      }
    });
  },
  240_000,
);

fixtureIt(
  "rebuilds the keeper's perceptions, episodes, beliefs and relationships from the journal as they were recorded live",
  async () => {
    await withFixtureOwner(async (owner) => {
      const { scope, authorization } = await worldWriter(owner);
      const live = (await storedDrafts(owner, `actor_id = '${KEEPER}'`)).map(({ draft }) => draft);
      expect(live.filter((draft) => draft.type === "EpisodeRecorded").length).toBeGreaterThan(0);
      expect(live.filter((draft) => draft.type === "BeliefRevised").length).toBeGreaterThan(0);
      expect(live.filter((draft) => draft.type === "RelationshipRevised").length).toBeGreaterThan(
        0,
      );
      const [first] = live;
      if (first === undefined) throw new Error("keeper perceived nothing");
      const declared = (first.payload.provenance as { policyVersion: string }).policyVersion;
      const at = declared.lastIndexOf("@");
      const policy = perceptionPolicyOf([
        {
          id: declared.slice(0, at),
          version: Number(declared.slice(at + 1)),
          value: JSON.parse(
            await readFile(
              new URL(
                "../../../worlds/fixture/reference/resources/policies/perception.json",
                import.meta.url,
              ),
              "utf8",
            ),
          ),
        },
      ]);
      if (policy === undefined) throw new Error("perception policy missing");
      const beliefs = beliefPolicyOf([
        {
          id: "fixture.belief",
          version: 1,
          value: JSON.parse(
            await readFile(
              new URL(
                "../../../worlds/fixture/reference/resources/policies/belief.json",
                import.meta.url,
              ),
              "utf8",
            ),
          ),
        },
      ]);
      const client = connect(owner.fixture.environment);
      try {
        const rebuilt = await rebuildActorCognition(
          authorization,
          scope,
          policy,
          KEEPER,
          BigInt(await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors")),
          {
            snapshots: new PostgreSqlSnapshotStore(client),
            artifacts: new PostgreSqlArtifactStore(client),
            birth: new PostgreSqlWorldProvisioningStore(client),
            decodeResource,
            events: new JournalRangeReader(
              new PostgreSqlJournalRangeSource(client, authorization),
              JOURNAL_EVENT_REGISTRY,
            ),
          },
          beliefs,
          relationshipPolicyOf([await fixturePolicy("relationship", "fixture.relationship")]),
        );
        const shape = (draft: CognitiveEventDraft) => [
          draft.eventId,
          draft.type,
          draft.schemaVersion,
          draft.simulationTime,
          draft.payloadHash,
          draft.payload,
        ];
        // The live pass places each command's relationship revisions after its other drafts and the
        // rebuild each page's, so the other drafts compare in stream order and relationship revisions
        // in each edge's order.
        const relationship = (draft: CognitiveEventDraft) => draft.type === "RelationshipRevised";
        const byEdge = (drafts: readonly CognitiveEventDraft[]) =>
          drafts
            .filter(relationship)
            .map((draft) => draft.payload as { relationshipId: string; revision: number })
            .sort((left, right) =>
              left.relationshipId === right.relationshipId
                ? left.revision - right.revision
                : left.relationshipId < right.relationshipId
                  ? -1
                  : 1,
            );
        const other = (drafts: readonly CognitiveEventDraft[]) =>
          drafts.filter((draft) => !relationship(draft)).map(shape);
        expect(other(rebuilt.drafts)).toEqual(other(live));
        expect(byEdge(rebuilt.drafts)).toEqual(byEdge(live));
        expect(rebuilt.drafts.map(shape)).toEqual(expect.arrayContaining(live.map(shape)));
        expect(rebuilt.drafts.length).toBe(live.length);
        const storedHashInput = JSON.parse(
          await owner.sql(
            `SELECT json_agg(json_build_array(event_id, payload_hash) ORDER BY
                 (event_type = 'RelationshipRevised'),
                 CASE WHEN event_type <> 'RelationshipRevised' THEN actor_sequence END,
                 event_id COLLATE "C")
               FROM clockgrove.cognitive_events WHERE actor_id = '${KEEPER}'`,
          ),
        );
        const liveHash = `sha256:${sha256Hex(canonicalBytes(storedHashInput))}`;
        expect(rebuilt.cognitionHash).toBe(liveHash);
        if (process.env.CLOCKGROVE_WAVE6_REPLAY_REPORT)
          await writeFile(
            process.env.CLOCKGROVE_WAVE6_REPLAY_REPORT,
            JSON.stringify({
              liveHash,
              rebuiltHash: rebuilt.cognitionHash,
              liveEvents: live.length,
              rebuiltEvents: rebuilt.drafts.length,
            }),
            { mode: 0o600 },
          );
        // Each current-relationship row equals the fold: the latest rebuilt revision of its edge.
        const folded = new Map<string, unknown>();
        for (const payload of byEdge(rebuilt.drafts)) folded.set(payload.relationshipId, payload);
        expect(
          JSON.parse(
            await owner.sql(
              `SELECT json_agg(payload ORDER BY relationship_id) FROM clockgrove.actor_relationships
                WHERE actor_id = '${KEEPER}'`,
            ),
          ),
        ).toEqual([...folded.keys()].sort().map((id) => folded.get(id)));
      } finally {
        await client.close();
      }
    });
  },
  240_000,
);

// Issue 498 part 2: a routine decision reads its actor's current beliefs as recorded when its
// command starts, and records exactly which revisions it read, even while the pass lags behind.
fixtureIt(
  "records the belief revision a decision read while the pass lagged, as the why trace names it",
  async () => {
    await withFixtureOwner(async (owner) => {
      const held = JSON.parse(
        await owner.sql(
          `SELECT json_build_object('beliefId', belief_id, 'revision', revision, 'confidence', confidence,
              'at', payload->>'simulationTime')
             FROM clockgrove.actor_beliefs
            WHERE actor_id = '${KEEPER}' AND payload->'proposition'->>'subject' = 'fixture.snack-dish'`,
        ),
      ) as { beliefId: string; revision: number; confidence: number; at: string };
      const ref = `learned:${held.beliefId}@${held.revision}`;
      const fault = (on: boolean) =>
        owner.request(`/scene/perception-fault?${query(owner)}&on=${on}`, null);
      const cursor = () => owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors");
      const meals = () =>
        owner.sql(
          `SELECT count(*) FROM clockgrove.events WHERE event_type = 'resource.consumed'
              AND payload->>'kernelEvent' LIKE '%["consumerId", ["string", "${KEEPER}"]]%'
              AND payload->>'kernelEvent' LIKE '%["objectId", ["string", "fixture.snack-dish"]]%'`,
        );
      // The pass fails from here on: the keeper eats again, and a later decision of the keeper's
      // reads the belief as last recorded, though the meal that would revise it is committed.
      await fault(true);
      const lagging = await cursor();
      const before = await meals();
      let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
      let ate: number | undefined;
      let read: { commandId: string; draftIndex: number; document: string } | undefined;
      for (let step = 0; read === undefined && step < 40; step += 1) {
        at += 21_600_000n;
        const commandId = `lag-${step}`;
        const result = await owner.submit(advanceCommand(owner.world, commandId, at, null));
        expect(result.status, JSON.stringify({ result, logs: owner.logs() })).toBe(200);
        await settle(owner);
        if (ate === undefined) {
          if ((await meals()) !== before) ate = step;
          continue;
        }
        [read] = JSON.parse(
          await owner.sql(
            `SELECT coalesce(json_agg(json_build_object('commandId', command_id, 'draftIndex', draft_index,
                'document', document) ORDER BY draft_index), '[]')
               FROM clockgrove.decision_cognition_reads
              WHERE command_id = '${commandId}' AND object_id = '${KEEPER}'
                AND document::text LIKE '%${ref}%'`,
          ),
        ).map((row: { commandId: string; draftIndex: number; document: unknown }) => ({
          ...row,
          document: JSON.stringify(row.document),
        }));
      }
      if (read === undefined) throw new Error("no lagging decision read the keeper's belief");
      expect(await cursor()).toBe(lagging);
      // The record names the revision the decision read, with the value it read.
      const record = decodeCanonicalNode(JSON.parse(read.document)) as {
        objectId: string;
        inputRevision: bigint;
        simulationTime: bigint;
        reads: { ref: string }[];
      };
      expect(record.reads).toContainEqual({
        ref,
        kind: "belief",
        targetObjectId: "fixture.snack-dish",
        value: held.confidence,
        effectiveAt: BigInt(held.at),
      });
      // The receipt's trace names exactly the refs the record holds, and the why trace is that draft.
      const drafts = decodeCanonicalNode(
        JSON.parse(
          await owner.sql(
            `SELECT result->'projectionDelta'->'decisionTraces'->'drafts' FROM clockgrove.command_receipts
              WHERE command_id = '${read.commandId}'`,
          ),
        ),
      ) as readonly { decision: DecisionTrace }[];
      const decision = drafts[read.draftIndex]?.decision;
      expect([...(decision?.beliefRefs ?? []), ...(decision?.memoryRefs ?? [])].sort()).toEqual(
        record.reads.map((entry) => entry.ref),
      );
      const why = await owner.request("/v1/runtime/why", {
        version: 1,
        ...owner.scope,
        commandId: read.commandId,
      });
      expect(why).toMatchObject({ status: 200 });
      expect(decodeRecordedWhy(why.body).traces.drafts[read.draftIndex]).toMatchObject({
        draftIndex: read.draftIndex,
        objectId: record.objectId,
        inputRevision: record.inputRevision.toString(),
        simulationTime: record.simulationTime.toString(),
      });

      // Recovered: the meal of the gap revises the belief once, and the lagging record stands.
      await fault(false);
      at += 60_000n;
      expect((await owner.submit(advanceCommand(owner.world, "lag-done", at, null))).status).toBe(
        200,
      );
      await settle(owner);
      expect(
        await owner.sql(
          `SELECT (SELECT revision FROM clockgrove.actor_beliefs WHERE belief_id = '${held.beliefId}') > ${held.revision}
             AND count(*) = count(DISTINCT payload->>'revision')
             AND count(*) = max((payload->>'revision')::int)
             FROM clockgrove.cognitive_events
            WHERE event_type = 'BeliefRevised' AND payload->>'beliefId' = '${held.beliefId}'`,
        ),
      ).toBe("t");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.decision_cognition_reads
            WHERE command_id = '${read.commandId}' AND draft_index = ${read.draftIndex}
              AND document::text LIKE '%${ref}%'`,
        ),
      ).toBe("1");

      // A learned row that does not decode never stops the physical world: the command commits,
      // and its decisions read no learned cognition. The row is put back afterwards.
      const corrupt = `{"corrupt": "${held.beliefId}"}`;
      const original = await owner.sql(
        `SELECT payload::text FROM clockgrove.actor_beliefs WHERE belief_id = '${held.beliefId}'`,
      );
      const replace = (from: string, to: string) =>
        owner.sql(
          `SET session_replication_role = replica;
           UPDATE clockgrove.actor_beliefs SET payload = $json$${to}$json$::jsonb
            WHERE belief_id = '${held.beliefId}' AND payload = $json$${from}$json$::jsonb;
           RESET session_replication_role;`,
        );
      await replace(original, corrupt);
      const physical = await revision(owner);
      at += 21_600_000n;
      expect(
        (await owner.submit(advanceCommand(owner.world, "lag-corrupt", at, null))).status,
      ).toBe(200);
      expect(await revision(owner)).toBeGreaterThan(physical);
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.decision_cognition_reads
            WHERE command_id = 'lag-corrupt' AND document::text LIKE '%learned:%'`,
        ),
      ).toBe("0");
      await settle(owner);
      await replace(corrupt, original);
    });
  },
  240_000,
);

fixtureIt(
  "refuses an unsupported episode with a typed code and commits nothing",
  async () => {
    await withFixtureOwner(async (owner) => {
      const { scope, authorization } = await worldWriter(owner);
      const client = connect(owner.fixture.environment);
      try {
        const store = new PostgreSqlPerceptionStore(client);
        const [episode] = await storedDrafts(
          owner,
          `event_type = 'EpisodeRecorded' AND payload->>'sourceEventId' = '${meal.source}'`,
        );
        const [perceived] = await storedDrafts(owner, `event_id = '${meal.perception}'`);
        if (episode === undefined || perceived === undefined) throw new Error("meal missing");
        // The keeper is told of the meal: a hearsay perception it holds.
        const told = variant(perceived, (payload) => ({
          ...payload,
          perceptionId: "perception:told",
          provenance: {
            ...(payload.provenance as object),
            acquisition: "testimony",
            epistemic: "hearsay",
          },
        }));
        const cursor = BigInt(
          await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors"),
        );
        expect(await store.record(authorization, scope, cursor, cursor, [told])).toBe("recorded");
        const other = await owner.sql(
          `SELECT min(event_id) FROM clockgrove.cognitive_events
            WHERE actor_id = 'fixture.companion' AND event_type = 'PerceptionRecorded'`,
        );
        const citing = (perceptionId: string) => (payload: Record<string, unknown>) => ({
          ...payload,
          episodeId: `episode:citing-${perceptionId}`,
          perceptionIds: [perceptionId],
          provenance: {
            ...(payload.provenance as object),
            sources: [
              { kind: "perception", id: perceptionId, revision: 1 },
              { kind: "event", id: meal.source, revision: 1 },
            ],
          },
        });
        const asserting = (change: object) => (payload: Record<string, unknown>) => ({
          ...payload,
          episodeId: "episode:asserting",
          ...change,
        });
        const place = episode.draft.payload.place as { spaceId: string; regionIds: string[] };
        const time = episode.draft.payload.simulationTime as number;
        type Source = { kind: string; id: string; revision: number };
        const sources = (episode.draft.payload.provenance as { sources: Source[] }).sources;
        // Cites through its provenance as well as its perceptionIds: an extra source is checked too.
        const sourcing =
          (extra: Source, perceptionIds?: string[]) => (payload: Record<string, unknown>) => ({
            ...payload,
            episodeId: `episode:sourcing-${extra.id}`,
            ...(perceptionIds === undefined ? {} : { perceptionIds }),
            provenance: { ...(payload.provenance as object), sources: [...sources, extra] },
          });
        // A perception the keeper holds of another event, below the salience threshold.
        const [low] = await storedDrafts(
          owner,
          `actor_id = '${KEEPER}' AND event_type = 'PerceptionRecorded' AND payload ? 'perceived'
             AND payload->>'sourceEventId' <> '${meal.source}'
             AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_events e
                              WHERE e.event_type = 'EpisodeRecorded'
                                AND e.payload->'perceptionIds' ? cognitive_events.event_id)`,
        );
        if (low === undefined) throw new Error("no unremembered perception");
        const lowBody = low.draft.payload as {
          perceptionId: string;
          sourceEventId: string;
          sourceEventType: string;
          sourceRevision: number;
          perceived: { simulationTime: number; spaceId: string; regionIds: string[] };
        };
        const ofLow = (payload: Record<string, unknown>) => ({
          ...payload,
          episodeId: "episode:low",
          perceptionIds: [lowBody.perceptionId],
          sourceEventId: lowBody.sourceEventId,
          sourceEventType: lowBody.sourceEventType,
          simulationTime: lowBody.perceived.simulationTime,
          place: { spaceId: lowBody.perceived.spaceId, regionIds: lowBody.perceived.regionIds },
          participants: [],
          provenance: {
            ...(payload.provenance as object),
            sources: [
              { kind: "perception", id: lowBody.perceptionId, revision: lowBody.sourceRevision },
              { kind: "event", id: lowBody.sourceEventId, revision: lowBody.sourceRevision },
            ],
          },
        });
        const salience = episode.draft.payload.salience as Record<string, unknown>;
        const refusals = {
          "episode-perception-not-held": [
            citing(other),
            citing("perception:never"),
            sourcing({ kind: "perception", id: other, revision: 1 }),
            sourcing({ kind: "perception", id: "perception:never", revision: 1 }),
            sourcing({ kind: "perception", id: "perception:told", revision: 1 }),
          ],
          "episode-direct-unsupported": [
            citing("perception:told"),
            sourcing({ kind: "perception", id: "perception:told", revision: 1 }, [
              meal.perception,
              "perception:told",
            ]),
          ],
          "episode-assertion-unsupported": [
            asserting({ participants: [KEEPER, "fixture.snack-dish", "fixture.companion"] }),
            asserting({ place: { ...place, spaceId: "fixture.elsewhere" } }),
            asserting({ place: { ...place, regionIds: [...place.regionIds, "nowhere"] } }),
            asserting({ simulationTime: time + 1 }),
            asserting({ sourceEventType: "resource.offered" }),
            sourcing({ kind: "event", id: lowBody.sourceEventId, revision: 1 }),
            // Two held perceptions of different events: neither supports the other's experience.
            sourcing({ kind: "perception", id: lowBody.perceptionId, revision: 1 }, [
              meal.perception,
              lowBody.perceptionId,
            ]),
          ],
          "episode-salience-unsupported": [
            asserting({ salience: { ...salience, score: 99 } }),
            asserting({ salience: { ...salience, reason: "witness" } }),
            asserting({ salience: { ...salience, threshold: 0 } }),
            ofLow,
          ],
        };
        const before = await owner.sql(
          "SELECT count(*) || '/' || max(actor_sequence) FROM clockgrove.cognitive_events",
        );
        for (const [code, changes] of Object.entries(refusals))
          for (const change of changes) {
            const refused = await store
              .proposeEpisode(authorization, scope, variant(episode, change))
              .catch((error: unknown) => error);
            expect(refused).toBeInstanceOf(EpisodeRefusedError);
            expect((refused as EpisodeRefusedError).code).toBe(code);
          }
        expect(
          await owner.sql(
            "SELECT count(*) || '/' || max(actor_sequence) FROM clockgrove.cognitive_events",
          ),
        ).toBe(before);
      } finally {
        await client.close();
      }
    });
  },
  240_000,
);

// Issue 498 part 3: a pass that hangs is abandoned at the 30 s deadline (`HINT_PASS_DEADLINE_MS`),
// the physical world goes on, and the next commit's pass records the gap from the cursor, once.
// The deadline follows the test's clock (issue 632), which passes it without a real wait.
const HINT_PASS_DEADLINE_MS = 30_000;
fixtureIt(
  "abandons a pass held past its deadline, and the next commit's pass records the gap once",
  async () => {
    await withFixtureOwner(async (owner) => {
      const cursor = () => owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors");
      const held = await cursor();
      // A second connection holds the cursor row, as a hung connection would: the pass waits on it.
      const holder = connect(owner.fixture.environment, owner.fixture.database, "clockgrove_admin");
      let released = false;
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM clockgrove.perception_cursors FOR UPDATE");
        const physical = await revision(owner);
        let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
        at += 21_600_000n;
        const submitted = performance.now();
        const submittedAt = owner.clock.now();
        expect((await owner.submit(advanceCommand(owner.world, "held-1", at, null))).status).toBe(
          200,
        );
        // The command commits without waiting on the pass: any bound under the 30 s
        // `HINT_PASS_DEADLINE_MS` shows that, since a command that waited would return only after it
        // (the clock is not advanced until it has returned).
        // 20 s leaves 10 s below it, so the command's own work on a slow CI runner stays inside.
        expect(performance.now() - submitted).toBeLessThan(20_000);
        expect(await revision(owner)).toBeGreaterThan(physical);
        // The pass waits on the held row; its deadline was set before it asked for a connection.
        await expect
          .poll(() =>
            owner.sql(
              "SELECT count(*) > 0 FROM pg_stat_activity WHERE usename = 'clockgrove_runtime' AND wait_event_type = 'Lock'",
            ),
          )
          .toBe("t");
        // The pass set its deadline between the submit and now, on a clock that also moves with real
        // time: it is due between `submittedAt` and `lockSeen`, plus `HINT_PASS_DEADLINE_MS`.
        const lockSeen = owner.clock.now();
        const settling = settle(owner);
        // Not before the deadline: set to 2 s short of its earliest due time, read from the submit,
        // so the real time already spent above does not count against the margin. Only this `set`
        // call and the 500 ms window below spend it, leaving about 1.5 s for the set's Durable
        // Object calls on a slow runner. A pass that gave up before the deadline would have settled
        // within the window (timers check every 100 ms).
        await owner.clock.set(submittedAt + HINT_PASS_DEADLINE_MS - 2_000);
        expect(
          await Promise.race([
            settling.then(() => "settled"),
            new Promise((resolve) => setTimeout(resolve, 500, "held")),
          ]),
        ).toBe("held");
        // Past its latest due time, the pass gives up.
        await owner.clock.set(Math.max(owner.clock.now(), lockSeen + HINT_PASS_DEADLINE_MS));
        const passes = await settling;
        const settledAfter = owner.clock.now() - submittedAt;
        // The pass gave up, not long after the deadline, and moved nothing. The lower bound holds by
        // the clock's own advance (the "held" check above is what proves "not before").
        expect(settledAfter).toBeGreaterThanOrEqual(HINT_PASS_DEADLINE_MS);
        expect(settledAfter).toBeLessThan(45_000);
        expect(passes).toMatchObject({ started: expect.any(Number) });
        const { started, settled } = passes as { started: number; settled: number };
        expect(settled).toBe(started);
        expect(await cursor()).toBe(held);
        await holder.query("ROLLBACK");
        released = true;
      } finally {
        if (!released) await holder.query("ROLLBACK").catch(() => undefined);
        await holder.close();
      }
      // Released: the next commit's pass (or the abandoned one, now unblocked) covers the gap once.
      let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
      at += 60_000n;
      expect((await owner.submit(advanceCommand(owner.world, "held-2", at, null))).status).toBe(
        200,
      );
      await settle(owner);
      expect(
        await owner.sql(
          `SELECT ((SELECT covered_sequence FROM clockgrove.perception_cursors) = (SELECT max(partition_sequence) FROM clockgrove.events))
               || '/' || ((SELECT count(*) FROM clockgrove.cognitive_events WHERE command_id = 'held-1') > 0)
               || '/' || (count(*) = count(DISTINCT (actor_id, event_type, payload->>'sourceEventId', payload->>'beliefId', payload->>'episodeId', payload->>'relationshipId', payload->>'revision')))
             FROM clockgrove.cognitive_events WHERE command_id IN ('held-1', 'held-2')`,
        ),
      ).toBe("true/true/true");
      expect(await fingerprint(owner)).toMatch(/^\d+\/\w+\/\d+\/true\/\d+$/u);
    });
  },
  240_000,
);

fixtureIt(
  "limits held relationship history to 256 edges and still reads an overflow edge touched by evidence",
  async () => {
    // Seed synthetic edges after the journal-rebuild and native command journeys finish.
    await withFixtureOwner(async (owner) => {
      const { scope, authorization } = await worldWriter(owner);
      const client = connect(owner.fixture.environment);
      try {
        const store = new PostgreSqlPerceptionStore(client);
        const cursor = BigInt(
          await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors"),
        );
        const visit = await storedDrafts(owner, "command_id = 'visit'");
        const template = visit.find(
          ({ draft }) =>
            draft.type === "RelationshipRevised" &&
            draft.actorId === KEEPER &&
            draft.payload.type === "trust" &&
            draft.payload.cause === "evidence",
        );
        if (template === undefined) throw new Error("the visit did not record a trust revision");
        const seeded = Array.from({ length: 257 }, (_, index) => {
          const toActorId = `fixture.bound-neighbour-${index}`;
          const relationshipId = relationshipIdOf(scope.worldId, KEEPER, toActorId, "trust");
          const payload = {
            ...template.draft.payload,
            toActorId,
            relationshipId,
            magnitude: 1000,
            revision: 1,
            previousRevisionId: null,
          };
          return {
            commandId: template.commandId,
            draft: {
              ...template.draft,
              eventId: decodeOpaqueId(
                relationshipRevisionId(relationshipId, scope.timelineId, 1),
                "EventId",
              ),
              payload,
              payloadHash: computePayloadHash(payload),
            },
          };
        });
        expect(await store.record(authorization, scope, cursor, cursor, seeded)).toBe("recorded");
        const current = JSON.parse(
          await owner.sql(
            `SELECT json_agg(relationship_id ORDER BY relationship_id)
             FROM clockgrove.actor_relationships WHERE actor_id = '${KEEPER}'`,
          ),
        ) as string[];
        const overflow = current[256];
        if (overflow === undefined) throw new Error("the fixture did not exceed 256 edges");
        const history = {
          actorIds: [KEEPER],
          from: Number(template.draft.simulationTime),
          touched: [],
        };
        const heldIds = (await store.relationshipHistory(authorization, scope, history)).map(
          ({ payload }) => payload.relationshipId,
        );
        expect([...new Set(heldIds)]).toEqual(current.slice(0, 256));
        const touched = [{ actorId: KEEPER, relationshipId: overflow }];
        const touchedIds = (
          await store.relationshipHistory(authorization, scope, { ...history, touched })
        ).map(({ payload }) => payload.relationshipId);
        expect([...new Set(touchedIds)]).toEqual(current.slice(0, 257));
        const remaining = await store.relationshipHistory(authorization, scope, {
          ...history,
          afterRelationshipId: current[255]!,
        });
        expect([...new Set(remaining.map(({ payload }) => payload.relationshipId))]).toEqual(
          current.slice(256),
        );
        expect(
          await store.relationshipHistory(authorization, scope, {
            ...history,
            afterRelationshipId: current[current.length - 1]!,
          }),
        ).toEqual([]);
      } finally {
        await client.close();
      }
    });
  },
);

it.skipIf(childPack !== "playground")(
  "records no cognitive event in a world that declares no cognitive actors",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const target = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
      expect(
        (await owner.submit(advanceCommand(owner.world, "p1", target + 600_000n, null))).status,
      ).toBe(200);
      await settle(owner);
      expect(
        await owner.sql(
          `SELECT (SELECT count(*) > 3 FROM clockgrove.events WHERE command_id = 'p1')
             || '/' || (SELECT count(*) FROM clockgrove.cognitive_events)
             || '/' || (SELECT count(*) FROM clockgrove.perception_cursors)`,
        ),
      ).toBe("true/0/0");
    });
  },
  240_000,
);
