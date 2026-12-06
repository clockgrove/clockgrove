import { beliefIdOf, beliefRevisionId, canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { expect, it, vi } from "vitest";
import { advanceCommand, truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/consolidation.journey.postgres.test.ts";
const ACTOR = "fixture.keeper";
const DISH = "fixture.snack-dish";
const json = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;

/** Establish one newer direct episode for the keeper's older belief before booting workerd. */
async function prepare(fixture: Parameters<typeof truthOf>[0]): Promise<void> {
  const sql = truthOf(fixture);
  const origin = JSON.parse(
    await sql(`
    SELECT json_build_object('worldId', e.world_id, 'timelineId', e.timeline_id, 'spaceId', e.space_id,
                           'eventId', e.event_id, 'simulationTime', e.simulation_time)
      FROM clockgrove.events e WHERE e.event_type = 'WorldGenesisCreated' LIMIT 1
  `),
  ) as {
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
    readonly eventId: string;
    readonly simulationTime: number;
  };
  const proposition = { subject: DISH, relation: "relieves-hunger", object: ACTOR } as const;
  const beliefId = beliefIdOf(origin.worldId, ACTOR, proposition);
  const provenance = {
    ownerActorId: ACTOR,
    sources: [{ kind: "event", id: origin.eventId, revision: 1 }],
    acquisition: "direct-perception",
    epistemic: "direct",
    policyVersion: "native-test",
    modelVersion: "none",
  } as const;
  const belief = {
    beliefId,
    provenance,
    proposition,
    confidence: 7500,
    status: "active",
    revision: 1,
    previousRevisionId: null,
    episodeId: "prior-snack",
    evidence: "supports",
    simulationTime: origin.simulationTime - 2,
  };
  const episode = {
    episodeId: "newer-snack",
    provenance: {
      ...provenance,
      sources: [
        { kind: "perception", id: "native-snack-perception", revision: 1 },
        ...provenance.sources,
      ],
    },
    label: "direct",
    perceptionIds: ["native-snack-perception"],
    sourceEventId: origin.eventId,
    sourceEventType: "resource.consumed",
    salience: { policyVersion: "native-test", score: 5000, threshold: 1000, reason: "consumed" },
    simulationTime: origin.simulationTime - 1,
    place: { spaceId: origin.spaceId, regionIds: [] },
    participants: [ACTOR, DISH],
  };
  const beliefEventId = beliefRevisionId(beliefId, origin.timelineId, 1);
  const hash = (value: unknown) => `sha256:${sha256Hex(canonicalBytes(value))}`;
  await sql(`
    WITH origin AS (
      SELECT e.tenant_id, e.world_id, e.timeline_id, e.command_id,
             e.attribution->>'authorityDecisionId' AS decision_id
        FROM clockgrove.events e WHERE e.event_type = 'WorldGenesisCreated' LIMIT 1
    ), evidence(actor_sequence, event_id, event_type, simulation_time, payload, payload_hash) AS (
      VALUES (1, '${beliefEventId}', 'BeliefRevised', ${belief.simulationTime}, ${json(belief)}, '${hash(belief)}'),
             (2, 'native-newer-snack', 'EpisodeRecorded', ${episode.simulationTime}, ${json(episode)}, '${hash(episode)}')
    )
    INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
      event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
      principal_id, command_id, authority_decision_id)
    SELECT tenant_id, world_id, timeline_id, '${ACTOR}', actor_sequence, event_id, event_type, 2,
      simulation_time, 'private_cognition', payload, payload_hash, 'system:world:' || world_id, command_id, decision_id
    FROM origin CROSS JOIN evidence;
    INSERT INTO clockgrove.actor_beliefs (tenant_id, world_id, timeline_id, actor_id, belief_id, revision,
      revision_event_id, confidence, status, payload, principal_id)
    SELECT tenant_id, world_id, timeline_id, actor_id, '${beliefId}', 1, event_id,
      7500, 'active', payload, principal_id
    FROM clockgrove.cognitive_events WHERE event_id = '${beliefEventId}';
  `);
}

it.skipIf(isNativeWorldOwnerChild())(
  "runs the consolidation workflow with the route down",
  async () => {
    vi.stubEnv("NATIVE_CONSOLIDATION_FAILURE", "1");
    try {
      await runNativeWorldOwnerProcess(FILE, "fixture/reference", { prepare });
    } finally {
      vi.unstubAllEnvs();
    }
  },
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "keeps committing physical commands when native consolidation fails",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const time = BigInt(
        await owner.sql("SELECT simulation_time FROM clockgrove.partition_states"),
      );
      const sourceHashes = () =>
        owner.sql(`
          SELECT jsonb_object_agg(event_id, payload_hash)
            FROM clockgrove.cognitive_events WHERE actor_id = '${ACTOR}'
              AND payload->'provenance'->>'policyVersion' = 'native-test'
        `);
      const before = await sourceHashes();
      const advance = (key: string, at: bigint) =>
        owner.submit(advanceCommand(owner.world, key, at, null));
      const committed = await advance("consolidation-first-advance", time + 100n);
      expect(committed.status, JSON.stringify(committed.body)).toBe(200);
      await expect
        .poll(
          () =>
            owner.sql(`
        SELECT state || ':' || coalesce(failed_step,'-') || ':' || coalesce(reason,'-')
          FROM clockgrove.consolidation_jobs WHERE actor_id = '${ACTOR}'
      `),
          { timeout: 30_000 },
        )
        .toBe("failed:decide:consolidation-model-failed");
      expect(
        await owner.sql(`SELECT manifest->>'modelVersion' FROM clockgrove.consolidation_jobs
                          WHERE actor_id = '${ACTOR}'`),
      ).toBe("scripted/consolidation");
      expect(
        await owner.sql(`
          SELECT jsonb_object_agg(item->>'eventId', item->>'payloadHash')
            FROM clockgrove.consolidation_jobs job
            CROSS JOIN LATERAL jsonb_array_elements(job.manifest->'items') AS entries(item)
           WHERE job.actor_id = '${ACTOR}'
        `),
      ).toBe(before);

      const afterFailure = await advance("consolidation-second-advance", time + 200n);
      expect(afterFailure.status, JSON.stringify(afterFailure.body)).toBe(200);
      expect(await owner.sql("SELECT simulation_time FROM clockgrove.partition_states")).toBe(
        String(time + 200n),
      );
      expect(
        await owner.sql(`
        SELECT count(*) FROM clockgrove.command_receipts WHERE status = 'committed'
          AND command_id IN ('consolidation-first-advance', 'consolidation-second-advance')
      `),
      ).toBe("2");
      expect(
        await owner.sql(`
        SELECT count(*) FROM clockgrove.consolidation_jobs WHERE actor_id = '${ACTOR}'
      `),
      ).toBe("1");
      expect(await sourceHashes()).toBe(before);
      expect(
        await owner.sql(`
          SELECT count(*) FROM clockgrove.cognitive_events
           WHERE event_type = 'ConsolidationRecorded'
              OR payload->'provenance'->>'acquisition' = 'consolidation'
        `),
      ).toBe("0");
    });
  },
  90_000,
);
