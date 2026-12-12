import {
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodePerceptionRecorded,
  decodeRecordedWhy,
} from "@clockgrove/contracts";
import { expect } from "vitest";
import { captureNorthStarRain } from "../../../../tests/e2e/north-star/captured-rain.js";
import { advanceCommand } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { readEvidence } from "./north-star-reads.js";

export async function northStarRainDecision(owner: NativeWorldOwner) {
  const captured = await captureNorthStarRain(owner);
  const placed = await owner.submit({
    ...advanceCommand(owner.world, "north-star-approach-porch", 0n, null),
    expected: {
      partitionRevision: BigInt(
        await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
      ),
    },
    type: "movement.start",
    payload: {
      schemaVersion: 1,
      objectId: "fixture.keeper",
      destination: {
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [9500n, 8000n] },
      },
      unitsPerSecond: 1000n,
    },
  });
  expect(placed.status, JSON.stringify(placed.body)).toBe(200);
  const before = JSON.parse(
    await owner.sql(
      "SELECT json_build_object('revision',revision::text,'time',simulation_time::text)::text FROM clockgrove.partition_states",
    ),
  );
  const command = advanceCommand(
    owner.world,
    "north-star-rain-decision",
    BigInt(before.time) + 120000n,
    null,
    { maxInputs: 1024, maxEvents: 4096 },
  );
  const receipt = await owner.submit(command);
  expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
  const why = await owner.request("/v1/runtime/why", {
    version: 1,
    ...owner.scope,
    commandId: command.commandId,
  });
  expect(why.status, JSON.stringify(why.body)).toBe(200);
  const view = decodeRecordedWhy(why.body);
  const keeper = view.traces.drafts.filter((draft) => draft.objectId === "fixture.keeper");
  expect(keeper.length).toBeGreaterThan(0);
  for (const draft of keeper) {
    expect(BigInt(draft.inputRevision)).toBeGreaterThanOrEqual(BigInt(before.revision));
    expect(draft.candidates.length).toBeGreaterThan(0);
    for (const candidate of draft.candidates) {
      expect(candidate.features).toContainEqual({ name: "rain", value: "9000" });
    }
  }
  // The on-choice rule can append a tally transfer after the decision commits.
  const query = new URLSearchParams(owner.scope);
  const rules = await owner.request(`/scene/rule-passes?${query}`, null);
  expect(rules.status, JSON.stringify(rules.body)).toBe(200);
  expect(rules.body).toEqual({ settled: true });
  const perceptions = await owner.request(`/scene/perception-passes?${query}`, null);
  expect(perceptions.status, JSON.stringify(perceptions.body)).toBe(200);
  const learning = await readEvidence(
    owner,
    "world",
    async (client) =>
      (
        await client.query(
          `SELECT b.event_id AS belief_event_id, b.payload AS belief, ep.payload AS episode,
      p.payload AS perception, e.event_id AS source_event_id, e.command_id AS source_command_id
     FROM clockgrove.cognitive_events b
     JOIN clockgrove.cognitive_events ep USING (tenant_id,world_id,timeline_id,actor_id)
     JOIN clockgrove.cognitive_events p USING (tenant_id,world_id,timeline_id,actor_id)
     JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id)=(b.tenant_id,b.world_id,b.timeline_id)
       AND e.event_id=ep.payload->>'sourceEventId'
     WHERE b.tenant_id=$1 AND b.world_id=$2 AND b.timeline_id=$3 AND b.actor_id='fixture.keeper'
       AND b.event_type='BeliefRevised' AND b.payload->'proposition'->>'relation'='shelters'
       AND ep.event_type='EpisodeRecorded' AND ep.event_id=b.payload->>'episodeId'
       AND p.event_type='PerceptionRecorded' AND p.event_id=ep.payload->'perceptionIds'->>0
       AND e.event_type='movement.completed'`,
          [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId],
        )
      ).rows,
  );
  expect(learning).toHaveLength(1);
  const learned = learning[0] as {
    belief_event_id: string;
    belief: unknown;
    episode: unknown;
    perception: unknown;
    source_event_id: string;
    source_command_id: string;
  };
  const belief = decodeBeliefRevised(learned.belief);
  const episode = decodeEpisodeRecorded(learned.episode);
  const perception = decodePerceptionRecorded(learned.perception);
  expect(belief.proposition).toEqual({
    subject: "fixture.porch",
    relation: "shelters",
    object: "fixture.keeper",
  });
  expect(belief.provenance.acquisition).toBe("direct-perception");
  expect(belief.confidence).toBe(7500);
  expect(episode.perceptionIds).toEqual([perception.perceptionId]);
  expect(perception.sourceEventId).toBe(learned.source_event_id);
  expect(episode.sourceEventId).toBe(learned.source_event_id);
  expect(learned.source_command_id).toBe(command.commandId);
  expect(belief.provenance.sources).toEqual(episode.provenance.sources);
  expect(episode.provenance.sources).toContainEqual({
    kind: "event",
    id: learned.source_event_id,
    revision: perception.sourceRevision,
  });
  expect(
    [belief.provenance, episode.provenance, perception.provenance].map((p) => p.ownerActorId),
  ).toEqual(Array(3).fill("fixture.keeper"));
  const weather = JSON.parse(
    await owner.sql(
      "SELECT coalesce(json_agg(event_id ORDER BY journal_position),'[]'::json)::text FROM clockgrove.events WHERE event_type IN ('weather.changed','weather.transitioned')",
    ),
  );
  expect(weather).toEqual([captured.weatherEventId]);
  return {
    captured,
    decisionCommandId: command.commandId,
    decisions: keeper,
    learning: {
      beliefEventId: learned.belief_event_id,
      belief,
      episode,
      perception,
      sourceEventId: learned.source_event_id,
    },
  };
}
