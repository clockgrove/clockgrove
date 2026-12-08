import { computePayloadHash } from "@clockgrove/application";
import type { RelationshipRevisedPayload } from "@clockgrove/contracts";
import { relationshipIdOf, relationshipRevisionId } from "@clockgrove/kernel";
import { expect } from "vitest";
import type { NativeWorldOwner } from "./native-harness.js";

/** Only the neighbours are fixtures. Keep the kit's actual witnessed relationship to the author. */
export async function placeAuthorTrustBeyondPage(
  owner: NativeWorldOwner,
  kit: string,
  author: string,
) {
  const { tenantId, timelineId, worldId } = owner.scope;
  await owner.withSqlClient(async (client) => {
    const { rows } = await client.query(
      `SELECT e.event_id,e.payload FROM clockgrove.actor_relationships r
         JOIN clockgrove.cognitive_events e ON (e.tenant_id,e.event_id)=(r.tenant_id,r.revision_event_id)
         WHERE (r.tenant_id,r.timeline_id,r.actor_id,r.to_actor_id,r.relationship_type)=($1,$2,$3,$4,'trust')`,
      [tenantId, timelineId, kit, author],
    );
    expect(rows).toHaveLength(1);
    const actual = rows[0] as { event_id: string; payload: RelationshipRevisedPayload };
    expect(actual.payload.magnitude).toBe(200);
    const neighbours = [];
    for (let i = 0; neighbours.length < 256; i++) {
      const toActorId = `fixture.guide-neighbour-${i}`;
      const relationshipId = relationshipIdOf(worldId, kit, toActorId, "trust");
      if (relationshipId >= actual.payload.relationshipId) continue;
      const payload = {
        ...actual.payload,
        toActorId,
        relationshipId,
        revision: 1,
        previousRevisionId: null,
      };
      neighbours.push({
        event_id: relationshipRevisionId(relationshipId, timelineId, 1),
        payload,
        payload_hash: computePayloadHash(payload),
      });
    }
    // Bulk-load valid journal revisions and their projections together. The subsequent read and
    // trust calculation still go through the ordinary Talk, system perception and replay paths.
    await client.query(
      `WITH seed AS (SELECT * FROM clockgrove.cognitive_events WHERE tenant_id=$1 AND event_id=$2),
          head AS (SELECT max(actor_sequence) AS n FROM clockgrove.cognitive_events WHERE tenant_id=$1 AND timeline_id=$3 AND actor_id=$4),
          neighbours AS (SELECT item, ord FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS rows(item,ord)),
          revisions AS (
            INSERT INTO clockgrove.cognitive_events
              SELECT (jsonb_populate_record(NULL::clockgrove.cognitive_events, to_jsonb(seed)||item||jsonb_build_object('actor_sequence',head.n+ord))).*
              FROM seed,head,neighbours RETURNING *
          )
          INSERT INTO clockgrove.actor_relationships(tenant_id,world_id,timeline_id,actor_id,relationship_id,
             to_actor_id,relationship_type,revision,revision_event_id,magnitude,payload,principal_id)
          SELECT tenant_id,world_id,timeline_id,actor_id,payload->>'relationshipId',payload->>'toActorId',
             'trust',1,event_id,(payload->>'magnitude')::integer,payload,principal_id FROM revisions`,
      [tenantId, actual.event_id, timelineId, kit, JSON.stringify(neighbours)],
    );
    const predecessors = await client.query(
      `SELECT count(*) >= 256 AS beyond_page FROM clockgrove.actor_relationships
        WHERE (tenant_id,timeline_id,actor_id)=($1,$2,$3) AND relationship_id<$4`,
      [tenantId, timelineId, kit, actual.payload.relationshipId],
    );
    expect(predecessors.rows).toEqual([{ beyond_page: true }]);
  });
}
