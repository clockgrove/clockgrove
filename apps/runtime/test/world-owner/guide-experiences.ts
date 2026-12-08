import {
  type BeliefRelation,
  decodeBeliefRevised,
  decodeEpisodeRecorded,
} from "@clockgrove/contracts";
import type { NativeWorldOwner } from "./native-harness.js";

/** The actor's belief revisions and their own originating episodes, in recorded order. */
export function guideExperiences(
  owner: NativeWorldOwner,
  actor: string,
  subject: string,
  relation: BeliefRelation,
) {
  const { tenantId, worldId, timelineId } = owner.scope;
  return owner.withSqlClient(async (client) => {
    const result = await client.query(
      `SELECT b.event_id,b.principal_id,b.payload,e.event_id AS episode_id,e.principal_id AS episode_writer,e.payload AS episode
       FROM clockgrove.cognitive_events b JOIN clockgrove.cognitive_events e USING (tenant_id,world_id,timeline_id,actor_id)
       WHERE (b.tenant_id,b.world_id,b.timeline_id,b.actor_id)=($1,$2,$3,$4) AND b.event_type='BeliefRevised'
       AND b.payload->'proposition'->>'subject'=$5 AND b.payload->'proposition'->>'relation'=$6
       AND e.event_type='EpisodeRecorded' AND e.payload->>'episodeId'=b.payload->>'episodeId' ORDER BY b.actor_sequence`,
      [tenantId, worldId, timelineId, actor, subject, relation],
    );
    const rows = result.rows as readonly {
      event_id: string;
      principal_id: string;
      payload: unknown;
      episode_id: string;
      episode_writer: string;
      episode: unknown;
    }[];
    return rows.map((row) => ({
      beliefId: row.event_id,
      belief: decodeBeliefRevised(row.payload),
      beliefWriter: row.principal_id,
      episodeId: row.episode_id,
      episode: decodeEpisodeRecorded(row.episode),
      episodeWriter: row.episode_writer,
    }));
  });
}
