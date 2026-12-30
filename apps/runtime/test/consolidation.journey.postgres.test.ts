// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: Runs due consolidation through the native workflow without blocking physical commands
//   or changing source cognition when the model route fails
import { openConsolidation, runConsolidation } from "@clockgrove/application";
import {
  beliefIdOf,
  beliefRevisionId,
  canonicalBytes,
  DEFAULT_CONSOLIDATION_POLICY,
  sha256Hex,
} from "@clockgrove/kernel";
import { expect, it, vi } from "vitest";
import { advanceCommand, fixtureConsolidation, truthOf, withClient } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

import { physicalHead, recordPhysicalProgress } from "./world-owner/physical-progress.js";

const FILE = "apps/runtime/test/consolidation.journey.postgres.test.ts";
const PROGRESS_CASE = "keeps committing physical commands when native consolidation fails";
const ACTOR = "fixture.keeper";
const QUIET = "fixture.companion";
const DAY = DEFAULT_CONSOLIDATION_POLICY.cadenceMs;
const DISH = "fixture.snack-dish";
const json = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;

/** Seed the keeper's new evidence, or a quiet actor's already reflected episode. */
async function prepareActor(fixture: Parameters<typeof truthOf>[0], actor: string) {
  const sql = truthOf(fixture);
  const origin = JSON.parse(
    await sql(`
    SELECT json_build_object('tenantId', e.tenant_id, 'worldId', e.world_id, 'timelineId', e.timeline_id, 'spaceId', e.space_id,
                           'eventId', e.event_id, 'simulationTime', e.simulation_time)
      FROM clockgrove.events e WHERE e.event_type = 'WorldGenesisCreated' LIMIT 1
  `),
  ) as {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly spaceId: string;
    readonly eventId: string;
    readonly simulationTime: number;
  };
  const quiet = actor === QUIET;
  const time = origin.simulationTime - (quiet ? 3 * DAY : 0);
  const proposition = { subject: DISH, relation: "relieves-hunger", object: actor } as const;
  const beliefId = beliefIdOf(origin.worldId, actor, proposition);
  const provenance = {
    ownerActorId: actor,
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
    simulationTime: time - (quiet ? 1 : 2),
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
    simulationTime: time - (quiet ? 2 : 1),
    place: { spaceId: origin.spaceId, regionIds: [] },
    participants: [actor, DISH],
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
             (2, 'native-newer-snack-${actor}', 'EpisodeRecorded', ${episode.simulationTime}, ${json(episode)}, '${hash(episode)}')
    )
    INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id, actor_id, actor_sequence,
      event_id, event_type, schema_version, simulation_time, privacy_class, payload, payload_hash,
      principal_id, command_id, authority_decision_id)
    SELECT tenant_id, world_id, timeline_id, '${actor}', actor_sequence, event_id, event_type, 2,
      simulation_time, 'private_cognition', payload, payload_hash, 'system:world:' || world_id, command_id, decision_id
    FROM origin CROSS JOIN evidence;
    INSERT INTO clockgrove.actor_beliefs (tenant_id, world_id, timeline_id, actor_id, belief_id, revision,
      revision_event_id, confidence, status, payload, principal_id)
    SELECT tenant_id, world_id, timeline_id, actor_id, '${beliefId}', 1, event_id,
      7500, 'active', payload, principal_id
    FROM clockgrove.cognitive_events WHERE event_id = '${beliefEventId}';
  `);
  return origin;
}

async function prepare(fixture: Parameters<typeof truthOf>[0]): Promise<void> {
  await prepareActor(fixture, ACTOR);
  const { tenantId, worldId, timelineId, spaceId, simulationTime } = await prepareActor(
    fixture,
    QUIET,
  );
  const scope = { tenantId, worldId, timelineId, spaceId, actorId: QUIET };
  await withClient(fixture.environment, async (client) => {
    const ports = fixtureConsolidation(client);
    const familyScope = {
      ...scope,
      actorId: null,
      audience: { kind: "family" as const, id: ACTOR },
    };
    const family = await openConsolidation(ports, { scope: familyScope, simulationTime });
    if (family.status !== "opened") throw new Error("expected seeded family job");
    let calls = 0;
    const summarized = await runConsolidation(
      {
        ...ports,
        summarize: async (input) => {
          calls += 1;
          const source = [...input.sources].find(([, payload]) =>
            JSON.stringify(payload).includes('"member-of"'),
          );
          if (source === undefined)
            throw new Error("seeded household facts absent from model input");
          const [eventId, payload] = source;
          expect(payload).toMatchObject({
            familyFacts: expect.arrayContaining([
              expect.objectContaining({
                type: "member-of",
                from: ACTOR,
                to: "household:aad76dcd893a1ac592b7c56fda9c6fe6c30f92d1d4b03350fd5abef352f38bb4",
              }),
              expect.objectContaining({ type: "parent-of", from: ACTOR, to: "fixture.dependent" }),
            ]),
          });
          expect(
            input.manifest.publicSources?.find((item) => item.eventId === eventId)?.familyFacts,
          ).toEqual((payload as Readonly<Record<string, unknown>>).familyFacts);
          return {
            sentences: [
              {
                text: "The keeper belongs to the household and is a parent of the dependent.",
                cites: [eventId],
              },
            ],
          };
        },
      },
      familyScope,
      family.job.consolidationId,
    );
    expect(summarized.state).toBe("committed");
    expect(calls).toBe(1);
    expect((await runConsolidation(ports, familyScope, family.job.consolidationId)).state).toBe(
      "committed",
    );
    const prior = await openConsolidation(ports, {
      scope,
      simulationTime: simulationTime - 2 * DAY,
    });
    if (prior.status !== "opened") throw new Error("expected prior quiet actor job");
    expect((await runConsolidation(ports, scope, prior.job.consolidationId)).state).toBe(
      "committed",
    );
  });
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
  PROGRESS_CASE,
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
      const quietConfidence = async () =>
        Number(
          await owner.sql(`SELECT confidence FROM clockgrove.actor_beliefs WHERE actor_id='${QUIET}'
          AND payload->'proposition'->>'relation'='relieves-hunger'`),
        );
      const priorConfidence = await quietConfidence();
      const episodes = () =>
        owner.sql(`SELECT string_agg(event_id, ',' ORDER BY actor_sequence)
        FROM clockgrove.cognitive_events WHERE actor_id='${QUIET}' AND event_type='EpisodeRecorded'`);
      expect(await episodes()).toBe(`native-newer-snack-${QUIET}`);
      const quietJobs = () =>
        owner.sql(`SELECT string_agg(slot || ':' || state, ',' ORDER BY slot)
        FROM clockgrove.consolidation_jobs WHERE actor_id='${QUIET}'`);
      const slot = Math.floor(Number(time + 100n) / DAY);
      const prior = Math.floor((Number(time) - 2 * DAY) / DAY);
      expect(await quietJobs()).toBe(`${prior}:committed`);
      const advance = (key: string, at: bigint) =>
        owner.submit(advanceCommand(owner.world, key, at, null));
      const beforeFailure = await physicalHead(owner);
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
      const origin = await owner.sql(
        "SELECT trace_id FROM clockgrove.command_receipts WHERE command_id='consolidation-first-advance'",
      );
      const calls = owner.logs().filter((line) => line.includes("native-consolidation "));
      expect(calls.length).toBeGreaterThan(0);
      for (const line of calls) {
        expect(line).toMatch(/native-consolidation (?!0{32})[a-f0-9]{32} undefined/u);
        expect(line).not.toContain(origin);
      }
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

      const expectedJobs = `${prior}:committed,${slot}:committed`;
      await expect.poll(quietJobs, { timeout: 30_000 }).toBe(expectedJobs);
      const faded = await quietConfidence();
      expect(faded).toBeLessThan(priorConfidence);
      const afterFailure = await advance("consolidation-second-advance", time + 200n);
      expect(afterFailure.status, JSON.stringify(afterFailure.body)).toBe(200);
      await recordPhysicalProgress(
        owner,
        beforeFailure,
        "consolidation",
        "consolidation-second-advance",
        FILE,
        PROGRESS_CASE,
      );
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
      expect(await quietJobs()).toBe(expectedJobs);
      expect(await quietConfidence()).toBe(faded);
      expect(await episodes()).toBe(`native-newer-snack-${QUIET}`);
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.cognitive_events WHERE actor_id='${QUIET}'
        AND event_type='ConsolidationRecorded'`),
      ).toBe("2");
      expect(
        await owner.sql(`
          SELECT count(*) FROM clockgrove.cognitive_events
           WHERE actor_id = '${ACTOR}' AND (event_type = 'ConsolidationRecorded'
              OR payload->'provenance'->>'acquisition' = 'consolidation')
        `),
      ).toBe("0");
    });
  },
  90_000,
);
