import {
  GraphNodeNotFoundError,
  GraphTraversalRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import {
  ACTOR_HOUSEHOLD_PAGE_SIZE,
  type ActorHouseholdEdge,
  type ActorHouseholdRequest,
  type ActorHouseholdView,
  GRAPH_TRAVERSAL_DEADLINE_MS,
} from "@clockgrove/contracts";
import { COGNITIVE_OVERLAY_CTE } from "./postgres-cognitive-overlay.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import { askingForGraph } from "./postgres-world-graph.js";

/** One keyset page, using only the existing public and private projections under the caller's RLS. */
export function readActorHousehold(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  input: ActorHouseholdRequest,
): Promise<ActorHouseholdView> {
  return askingForGraph(client, authorization, input.scope, GraphNodeNotFoundError, () =>
    readHouseholdPage(client, authorization, input),
  );
}

async function readHouseholdPage(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  input: ActorHouseholdRequest,
): Promise<ActorHouseholdView> {
  const { actorId, scope, after } = input;
  const route = [scope.tenantId, scope.worldId, scope.timelineId, actorId];
  const ceilingAdmits =
    authorization.privacyCeiling.allowedCategories.includes("private_cognition");
  const readLimit = ACTOR_HOUSEHOLD_PAGE_SIZE + 1;
  try {
    return await withClientTransaction(
      client,
      {
        settings: { statement_timeout: String(GRAPH_TRAVERSAL_DEADLINE_MS) },
        authorization,
        begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      },
      async () => {
        const actor = await client.query(
          `SELECT 1 FROM clockgrove.graph_nodes
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND node_id = $4
            AND node_kind = 'actor'
          UNION ALL
          SELECT 1 FROM clockgrove.public_graph_fork_cut($1,$2,$3) cut
            JOIN clockgrove.graph_nodes node ON node.tenant_id=$1
              AND node.world_id=$2 AND node.timeline_id=cut.parent_timeline_id
            JOIN clockgrove.events event ON event.tenant_id=node.tenant_id AND event.event_id=node.first_event_id
          WHERE true
            AND node.node_id=$4 AND node.node_kind='actor'
            AND event.partition_id=cut.partition_id
            AND event.partition_sequence<=cut.head_sequence`,
          route,
        );
        if (actor.rows.length === 0) throw new GraphNodeNotFoundError(actorId);
        // Subjective ties need the actor in one of the caller's spaces (issue 1236), not only the ceiling.
        const visible =
          ceilingAdmits &&
          Boolean(
            (
              (
                await client.query(
                  "SELECT clockgrove.runtime_actor_visible($1,$2,$3,$4) AS visible",
                  route,
                )
              ).rows[0] as { visible: boolean }
            ).visible,
          );

        const rows: ActorHouseholdEdge[] = [];
        if (after?.kind !== "subjective") {
          const objective = await client.query(
            `WITH cut AS (SELECT * FROM clockgrove.public_graph_fork_cut($1,$2,$3))
             SELECT edge.edge_id AS "edgeId", edge.edge_type AS type,
                  edge.from_node AS "from", edge.to_node AS "to",
                  jsonb_build_object('role', 'source', 'eventId', event.event_id,
                    'eventType', event.event_type, 'simulationTime', event.simulation_time::text,
                    'recordedAt', to_char(event.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                    'commandId', event.command_id) AS evidence
             FROM clockgrove.graph_edges AS edge
             JOIN clockgrove.events AS event ON event.tenant_id = edge.tenant_id
                AND event.world_id = edge.world_id AND event.timeline_id = edge.timeline_id
                AND event.event_id = edge.source_event_id
            WHERE edge.tenant_id = $1 AND edge.world_id = $2
              AND ((edge.timeline_id = $3 AND edge.valid_to IS NULL)
                OR EXISTS (SELECT 1 FROM cut
                  WHERE edge.timeline_id=cut.parent_timeline_id
                    AND event.partition_id=cut.partition_id AND event.partition_sequence<=cut.head_sequence
                    AND NOT EXISTS (SELECT 1 FROM clockgrove.events ended
                      WHERE ended.tenant_id=edge.tenant_id AND ended.event_id=edge.ended_by_event_id
                        AND ended.partition_id=cut.partition_id AND ended.partition_sequence<=cut.head_sequence))) AND edge.access_class = 'public_scene'
              AND (edge.from_node = $4 AND edge.edge_type IN ('parent-of', 'member-of')
                   OR edge.to_node = $4 AND edge.edge_type = 'parent-of')
              AND ($5::text IS NULL OR edge.edge_id > $5)
            ORDER BY edge.edge_id LIMIT $6`,
            [...route, after?.edgeId ?? null, readLimit],
          );
          type Objective = Omit<Extract<ActorHouseholdEdge, { kind: "objective" }>, "kind">;
          for (const row of objective.rows as readonly Objective[])
            rows.push({ kind: "objective", ...row });
        }

        if (visible && rows.length < readLimit) {
          const subjective = await client.query(
            `WITH ${COGNITIVE_OVERLAY_CTE}, relationships AS (
               SELECT DISTINCT ON (payload->>'relationshipId') payload,event_id
                 FROM cognitive_overlay WHERE EXISTS (SELECT 1 FROM cognitive_cut)
                  AND actor_id=$4 AND event_type='RelationshipRevised'
                ORDER BY payload->>'relationshipId',read_sequence DESC
             ), page AS (
             SELECT payload->>'relationshipId' AS "edgeId", event_id AS "revisionEventId", payload AS relationship
               FROM relationships WHERE ($5::text IS NULL OR payload->>'relationshipId' > $5)
             UNION ALL
             SELECT relationship_id AS "edgeId",revision_event_id AS "revisionEventId",payload AS relationship
               FROM clockgrove.actor_relationships
              WHERE NOT EXISTS (SELECT 1 FROM cognitive_cut)
                AND tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4
                AND ($5::text IS NULL OR relationship_id>$5)
              ORDER BY "edgeId" LIMIT $6
             )
             SELECT page.*, (
               SELECT event_id FROM cognitive_overlay
                WHERE actor_id=$4 AND event_type='RelationshipRevised' AND schema_version=1
                  AND payload->>'relationshipId'=page."edgeId" AND payload->>'cause'='death'
                ORDER BY read_sequence LIMIT 1
             ) AS death
             FROM page ORDER BY "edgeId"`,
            [...route, after?.kind === "subjective" ? after.edgeId : null, readLimit - rows.length],
          );
          type Subjective = Omit<Extract<ActorHouseholdEdge, { kind: "subjective" }>, "kind">;
          for (const { death, ...row } of subjective.rows as readonly (Subjective & {
            death: string | null;
          })[])
            rows.push({
              kind: "subjective",
              ...row,
              ...(death === null ? {} : { observedDeathRevisionEventId: death }),
            });
        }

        const edges = rows.slice(0, ACTOR_HOUSEHOLD_PAGE_SIZE);
        const last = rows.length === readLimit ? edges.at(-1) : undefined;
        return {
          version: 1,
          actorId,
          subjective: visible ? "visible" : "withheld",
          pageSize: ACTOR_HOUSEHOLD_PAGE_SIZE,
          next: last === undefined ? null : { kind: last.kind, edgeId: last.edgeId },
          edges,
        };
      },
    );
  } catch (error) {
    if ((error as { code?: unknown }).code === "57014")
      throw new GraphTraversalRefusedError("graph_deadline_exceeded");
    throw error;
  }
}
