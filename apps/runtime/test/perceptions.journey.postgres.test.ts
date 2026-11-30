import type { WorldPartitionScope } from "@clockgrove/application";
import {
  type CognitiveEventDraft,
  decodeConversationSession,
  decodeOpaqueId,
  decodePrivacyCeiling,
} from "@clockgrove/contracts";
import { PostgreSqlPerceptionStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, connect } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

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
       || '/' || count(DISTINCT (actor_id, payload->>'sourceEventId'))
     FROM clockgrove.cognitive_events`,
  );

it.skipIf(!parent)(
  "records perceptions of the fixture world",
  () =>
    runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      timeoutMs: 240_000,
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
  300_000,
);
it.skipIf(!parent)(
  "records none in the playground world",
  () => runNativeWorldOwnerProcess(FILE, "playground", { timeoutMs: 240_000 }),
  300_000,
);

// The keeper walks away, out of the sight range (20000) of the others, who then move; it walks back
// and the companion moves once more. Rows are in the order the events were committed.
const FIXTURE = "fixture/reference";
const fixtureIt = it.skipIf(childPack !== FIXTURE);
let later: Awaited<ReturnType<typeof walk>>;

fixtureIt(
  "gives each cognitive actor in an event's audience exactly one perception of it",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await walk(owner, "m1", "fixture.keeper", 60_000n);
      await walk(owner, "m2", "fixture.companion", 9_500n);
      await walk(owner, "m3", "fixture.keeper", 9_000n);
      later = await walk(owner, "m4", "fixture.companion", 9_100n);
      expect(await settle(owner)).toEqual({ started: 4, settled: 4 });
      expect(await fingerprint(owner)).toMatch(/^57\/\w+\/44\/true\/57$/u);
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
    await withNativeWorldOwner(async (owner) => {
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
    await withNativeWorldOwner(async (owner) => {
      const before = await fingerprint(owner);
      expect(before).toMatch(/^57\/\w+\/44\/true\/57$/u);
      expect((await owner.submit(later)).status).toBe(200);
      await settle(owner);
      expect(await fingerprint(owner)).toBe(before);

      const drafts = async (commandId: string) =>
        (
          JSON.parse(
            await owner.sql(
              `SELECT coalesce(json_agg(json_build_object('commandId', command_id, 'actorId', actor_id,
                  'eventId', event_id, 'type', event_type, 'schemaVersion', schema_version,
                  'simulationTime', simulation_time::text, 'privacyClass', privacy_class,
                  'payloadHash', payload_hash, 'payload', payload) ORDER BY actor_id, actor_sequence), '[]')
                 FROM clockgrove.cognitive_events WHERE command_id = '${commandId}'`,
            ),
          ) as { commandId: string; simulationTime: string }[]
        ).map((row) => ({
          commandId: row.commandId,
          draft: {
            ...row,
            simulationTime: BigInt(row.simulationTime),
          } as unknown as CognitiveEventDraft,
        }));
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
    await withNativeWorldOwner(async (owner) => {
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
          `SELECT (SELECT count(*) FROM clockgrove.cognitive_events) = (SELECT count(DISTINCT (actor_id, payload->>'sourceEventId')) FROM clockgrove.cognitive_events)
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
    await withNativeWorldOwner(async (owner) => {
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
      await expect.poll(woken, { timeout: 60_000 }).toBe(wake(w1));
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
      await expect.poll(woken, { timeout: 60_000 }).toBe([w1, w2].sort().map(wake).join(" "));
    });
  },
  240_000,
);

fixtureIt(
  "wakes the actor for a perception configuration that names no event type",
  async () => {
    await withNativeWorldOwner(async (owner) => {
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
          () =>
            owner.sql(
              `SELECT count(*) > 0 AND bool_and(reason->>'kind' = 'perception')
                 FROM clockgrove.actor_activations WHERE actor_id = 'fixture.dependent'`,
            ),
          { timeout: 60_000 },
        )
        .toBe("t");
    });
  },
  240_000,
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
