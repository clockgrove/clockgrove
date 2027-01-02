import type { HeldPerception, RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  ACTOR_RELATIONSHIP_READ_LIMIT,
  computePayloadHash,
  EpisodeRefusedError,
  episodeRefusal,
  formEpisode,
  JOURNAL_EVENT_REGISTRY,
  type JournalExecuteResult,
  livePerceptionDrafts,
  type PerceivedCognition,
  type PerceptionStorePort,
  type RecordedMaintenance,
  silentDecayDrafts,
  verifyCognitiveEvents,
  type WorldCognitionPolicies,
  type WorldCommandPerceptions,
  type WorldPartitionScope,
} from "@clockgrove/application";
import type {
  BeliefRelation,
  BeliefRevisedPayload,
  CognitiveEventDraft,
  EpisodeRecordedPayload,
  RelationshipRevisedPayload,
} from "@clockgrove/contracts";
import { decodeOpaqueId, RELATIONSHIP_TYPES } from "@clockgrove/contracts";

import { COGNITIVE_OVERLAY_CTE, namedCognitiveEventsCte } from "./postgres-cognitive-overlay.js";
import { asWorldOwner } from "./postgres-partition-cognition.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

export interface PerceptionCursorScope {
  tenantId: string;
  worldId: string;
  timelineId: string;
  partitionId: string;
}

/** A perception and the command that wrote the perceived event. */
export interface RecordedPerceptionRow {
  readonly commandId: string;
  readonly draft: CognitiveEventDraft;
}

/**
 * Decision: at most this many cognitive drafts go to PostgreSQL in one statement,
 * about half a megabyte of them. A village's working morning perceives thousands of events.
 */
const RECORD_BATCH = 500;

function coveredSequence(rows: readonly unknown[]): bigint | undefined {
  const value = (rows[0] as Record<string, unknown> | undefined)?.covered_sequence;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TypeError("PostgreSQL returned a malformed covered_sequence");
  }
  return BigInt(value);
}

/** What a proposed episode came to: recorded, or linked to the actor's episode of the experience. */
export interface EpisodeProposalResult {
  readonly status: "recorded" | "linked";
  readonly episodeId: string;
}

export function decayCandidates(declared: WorldCommandPerceptions) {
  const policy = declared.relationships;
  if (!policy?.relationships || !declared.end) return;
  const cutoff = declared.end.simulationTime - policy.decayIntervalMs;
  if (cutoff < 0) return;
  return {
    cutoff,
    actors: declared.policy.actors.filter((actor) => !policy.optOutActors.includes(actor)),
    types: RELATIONSHIP_TYPES.filter((type) => policy.types[type].decay > 0),
  };
}

/**
 * The perception write path over `clockgrove.cognitive_events` and `clockgrove.perception_cursors`
 * (migration 0091). The caller is the world's system principal; the database admits each row only for
 * that principal citing an allowed decision of the same world and timeline.
 */
export class PostgreSqlPerceptionStore {
  constructor(private readonly client: PostgreSqlClient) {}

  /** The place owner already folded a live range. Claim its exact cursor and write the
   * resulting cognition in the same transaction. Gaps and guide readings need replay. */
  async recordLive(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    from: bigint,
    to: bigint,
    declared: WorldCommandPerceptions,
    cognition: WorldCognitionPolicies,
    live?: readonly JournalExecuteResult[],
  ) {
    const end = declared.end;
    if (!end || to <= from || !declared.perceptions)
      throw new Error("incomplete live perception range");
    const decay = live && live.length > 1 ? decayCandidates(live.at(-1)!.perceptions!) : undefined;
    return withClientTransaction(
      this.client,
      {
        authorization: {
          ...authorization,
          privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
        },
      },
      async () => {
        const moved = await this.client.query(
          `WITH owner AS MATERIALIZED (
           SELECT set_config('app.world_step',$2,true),set_config('app.world_step_timeline',$3,true),
             clockgrove.commands_in_play($1,$3,$7::text[]) AS current_line)
         UPDATE clockgrove.perception_cursors c SET covered_sequence=$6,updated_at=DEFAULT FROM owner
          WHERE owner.current_line AND c.tenant_id=$1 AND c.world_id=$2 AND c.timeline_id=$3 AND c.partition_id=$4
            AND c.covered_sequence=$5
            AND NOT EXISTS (SELECT FROM clockgrove.field_guide_readings($1,$2,$3,$4,$6))
          RETURNING EXISTS(SELECT FROM clockgrove.activation_perception_subscribers($1,$2,$3)) AS subscribers`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.partitionId,
            from.toString(),
            to.toString(),
            live?.map((step) => step.perceptions!.end!.commandId) ?? [end.commandId],
          ],
        );
        const row = moved.rows[0] as { subscribers: boolean } | undefined;
        if (!row) return;
        const history: Pick<PerceptionStorePort, "beliefHistory" | "relationshipHistory"> = {
          beliefHistory: (_, at, beliefs) => this.beliefHistoryInTransaction(at, beliefs),
          relationshipHistory: (_, at, request) =>
            this.relationshipHistoryInTransaction(at, request),
        };
        const save = async (drafts: readonly RecordedPerceptionRow[]) => {
          verifyCognitiveEvents(
            drafts.map((row) => row.draft),
            JOURNAL_EVENT_REGISTRY,
          );
          await this.writeDrafts(authorization, scope, drafts);
        };
        let edges: Awaited<ReturnType<PerceptionStorePort["relationshipHistory"]>> = [];
        let capped = false;
        const batch = await livePerceptionDrafts(authorization, scope, declared, cognition, {
          ...history,
          relationshipHistory: async (auth, at, request) => {
            if (!decay) return history.relationshipHistory(auth, at, request);
            edges = await history.relationshipHistory(auth, at, {
              ...request,
              decayBefore: decay.cutoff,
            });
            // A later edge could displace an earlier one at the per-actor
            // ceiling. Keep the original read window when it might bind.
            if (edges.length + request.touched.length < ACTOR_RELATIONSHIP_READ_LIMIT) return edges;
            capped = true;
            return history.relationshipHistory(auth, at, request);
          },
        });
        const tail = decay ? live!.slice(1).map((step) => step.perceptions!.end!) : [];
        const drafts = [...batch.drafts];
        if (!capped) drafts.push(...silentDecayDrafts(scope, declared, edges, drafts, tail));
        await save(drafts);
        if (capped) {
          // Re-check only at real deadlines, after the previous write has
          // refreshed the due index. Every iteration consumes at least one end.
          let after: number | undefined;
          for (let i = 0; i < tail.length; ) {
            const due = await this.client.query(
              "SELECT clockgrove.first_decay($1,$2,$3,$4::jsonb)::text AS oldest",
              [
                scope.tenantId,
                scope.worldId,
                scope.timelineId,
                JSON.stringify({ ...decay, after }),
              ],
            );
            const oldest = (due.rows[0] as { oldest: string | null }).oldest;
            if (oldest === null) break;
            const time = Number(oldest) + declared.relationships!.decayIntervalMs;
            while (i < tail.length && tail[i]!.simulationTime < time) i++;
            if (i === tail.length) break;
            const step = await livePerceptionDrafts(
              authorization,
              scope,
              { ...declared, perceptions: [], end: tail[i++]! },
              cognition,
              history,
            );
            // A full read of permanent edges can hide a candidate. Until
            // another edge comes due the same read would return no change.
            after = step.drafts.length
              ? undefined
              : tail[i - 1]!.simulationTime - declared.relationships!.decayIntervalMs;
            await save(step.drafts);
            drafts.push(...step.drafts);
          }
        }
        return { ...batch, drafts, covered: to, subscribers: row.subscribers };
      },
    );
  }

  async guideReadings(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    through: bigint,
    commandId: string,
    replaying = false,
  ): Promise<readonly PerceivedCognition[]> {
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, scope, async () => {
        const result = await this.client.query(
          `SELECT * FROM clockgrove.field_guide_readings($1,$2,$3,$4,$5::bigint,$6)`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.partitionId,
            through.toString(),
            replaying,
          ],
        );
        const drafts: PerceivedCognition[] = [];
        for (const row of result.rows as {
          command_id: string;
          actor_id: string;
          reading: {
            grantEventId: string;
            grantRevision: number;
            documentId: string;
            version: number;
            authorActorId: string;
            sequence: number;
            simulationTime: number;
            spaceId: string;
            claims: { subjectId: string; relation: BeliefRelation }[];
          };
        }[]) {
          const { reading, actor_id: actorId } = row;
          const key = `${reading.grantEventId}:${actorId}`;
          const perceptionId = `guide-perception:${key}`;
          const source = {
            kind: "event" as const,
            id: reading.grantEventId,
            revision: reading.grantRevision,
          };
          const provenance = {
            ownerActorId: actorId,
            acquisition: "testimony",
            epistemic: "hearsay",
            policyVersion: "guide-testimony@1",
            modelVersion: "none",
            sources: [source],
          };
          const add = (
            type: CognitiveEventDraft["type"],
            eventId: string,
            payload: Record<string, unknown>,
            testimony?: PerceivedCognition["testimony"],
          ) => {
            drafts.push({
              commandId,
              sourceSequence: reading.sequence + 1,
              draft: {
                type,
                eventId: decodeOpaqueId(eventId, "EventId"),
                actorId,
                schemaVersion: 2,
                simulationTime: BigInt(reading.simulationTime),
                privacyClass: "private_cognition",
                payload,
                payloadHash: computePayloadHash(payload),
              },
              ...(testimony === undefined ? {} : { testimony }),
            });
          };
          add("PerceptionRecorded", perceptionId, {
            perceptionId,
            provenance,
            sourceEventId: reading.grantEventId,
            sourceEventType: "guide.read",
            sourceRevision: reading.grantRevision,
            reasonCode: "direct-target",
            detailLevel: "full",
            modality: "sight",
            resolverVersion: "guide-testimony@1",
            perceived: {
              simulationTime: reading.simulationTime,
              spaceId: reading.spaceId,
              regionIds: [],
              actorId: reading.authorActorId,
              targetId: actorId,
            },
          });
          const claim = reading.claims[0];
          const episode = formEpisode(drafts.at(-1)!.draft);
          if (episode === undefined) throw new TypeError("guide reading did not form an episode");
          const payload = {
            ...episode.payload,
            guide: {
              documentId: reading.documentId,
              version: reading.version,
              grantEventId: reading.grantEventId,
            },
          };
          drafts.push({
            commandId,
            sourceSequence: reading.sequence + 1,
            draft: { ...episode, payload, payloadHash: computePayloadHash(payload) },
            ...(claim === undefined
              ? {}
              : {
                  testimony: {
                    sourceSequence: reading.sequence + 1,
                    speakerId: reading.authorActorId,
                    subjectId: claim.subjectId,
                    relation: claim.relation,
                  },
                }),
          });
        }
        return drafts;
      }),
    );
  }

  /** The partition sequence through which perceptions are recorded; undefined with no cursor row. */
  async cursor(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
  ): Promise<bigint | undefined> {
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, scope, async () => {
        const result = await this.client.query(
          `SELECT covered_sequence::text AS covered_sequence FROM (
             SELECT covered_sequence, 0 AS priority FROM clockgrove.perception_cursors
              WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
             UNION ALL
             SELECT (cursor->>'coveredSequence')::bigint, 1
               FROM clockgrove.fork_manifests cut,
                    jsonb_array_elements(cut.manifest->'perceptionCursors') cursor
              WHERE cut.tenant_id = $1 AND cut.world_id = $4 AND cut.branch_timeline_id = $2
                AND cursor->>'partitionId' = $3
           ) cursors ORDER BY priority LIMIT 1`,
          [scope.tenantId, scope.timelineId, scope.partitionId, scope.worldId],
        );
        return coveredSequence(result.rows);
      }),
    );
  }

  /**
   * The latest stored revision of each belief asked for on the scope's timeline, as the belief fold
   * takes its history (`BeliefHistoryRevision`): one row per belief, however many revisions it has, so
   * the read does not grow with the world's age. One statement, one index probe per named belief
   * (`cognitive_events_belief_history`, migration 0095); a second, only for an actor asked for whole,
   * reads its current beliefs and those it inherits.
   */
  async beliefHistory(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    beliefs: readonly { readonly actorId: string; readonly beliefId?: string }[],
    inheritedOnly = false,
  ): Promise<readonly { readonly timelineId: string; readonly payload: BeliefRevisedPayload }[]> {
    if (beliefs.length === 0) return [];
    return withClientTransaction(this.client, { authorization }, () =>
      asWorldOwner(this.client, authorization, scope, () =>
        this.beliefHistoryInTransaction(scope, beliefs, inheritedOnly),
      ),
    );
  }
  private async beliefHistoryInTransaction(
    scope: PerceptionCursorScope,
    beliefs: readonly { readonly actorId: string; readonly beliefId?: string }[],
    inheritedOnly = false,
  ): Promise<readonly { readonly timelineId: string; readonly payload: BeliefRevisedPayload }[]> {
    if (beliefs.length === 0) return [];
    const named = beliefs.filter(({ beliefId }) => beliefId !== undefined);
    const whole = beliefs.filter(({ beliefId }) => beliefId === undefined);

    const rows: unknown[] = [];
    if (whole.length > 0)
      rows.push(
        ...(
          await this.client.query(
            `WITH ${COGNITIVE_OVERLAY_CTE}
           SELECT DISTINCT ON (belief_id) timeline_id, payload
             FROM (
               SELECT belief.belief_id, belief.timeline_id, belief.payload, 0 AS priority
                 FROM clockgrove.actor_beliefs belief
                WHERE belief.tenant_id = $1 AND belief.world_id = $2 AND belief.timeline_id = $3
                  AND NOT $5::boolean AND belief.actor_id = ANY ($4::text[])
               UNION ALL
               SELECT revision.payload->>'beliefId', revision.timeline_id, revision.payload, 1
                 FROM cognitive_cut cut
                 JOIN cognitive_heads head ON head.actor_id = ANY ($4::text[])
                 JOIN cut_events revision
                   ON revision.timeline_id = cut.parent_timeline_id
                  AND revision.actor_id = head.actor_id
                WHERE revision.tenant_id = $1 AND revision.world_id = $2
                  AND revision.actor_sequence <= head.actor_sequence
                  AND revision.event_type = 'BeliefRevised' AND revision.schema_version = 2
             ) known
            ORDER BY belief_id, priority, (payload->>'revision')::integer DESC`,
            [
              scope.tenantId,
              scope.worldId,
              scope.timelineId,
              whole.map((belief) => belief.actorId),
              inheritedOnly,
            ],
          )
        ).rows,
      );
    if (named.length > 0) {
      const result = await this.client.query(
        `WITH ${COGNITIVE_OVERLAY_CTE}
           SELECT latest.timeline_id, latest.payload
             FROM unnest($4::text[], $5::text[]) AS belief (actor_id, belief_id)
             CROSS JOIN LATERAL (
               SELECT candidate.timeline_id, candidate.payload
                 FROM (
                   (SELECT revision.timeline_id, revision.payload, 0 AS priority
                      FROM clockgrove.cognitive_events revision
                     WHERE revision.tenant_id = $1 AND revision.world_id = $2
                       AND NOT $6::boolean AND revision.timeline_id = $3 AND revision.actor_id = belief.actor_id
                       AND revision.payload->>'beliefId' = belief.belief_id
                       AND revision.event_type = 'BeliefRevised' AND revision.schema_version = 2
                     ORDER BY (revision.payload->>'revision')::integer DESC LIMIT 1)
                   UNION ALL
                   (SELECT revision.timeline_id, revision.payload, 1 AS priority
                      FROM cognitive_cut cut
                      JOIN cognitive_heads head ON head.actor_id = belief.actor_id
                      JOIN cut_events revision
                        ON revision.timeline_id = cut.parent_timeline_id
                     WHERE revision.tenant_id = $1 AND revision.world_id = $2
                       AND revision.actor_id = belief.actor_id
                       AND revision.actor_sequence <= head.actor_sequence
                       AND revision.payload->>'beliefId' = belief.belief_id
                       AND revision.event_type = 'BeliefRevised' AND revision.schema_version = 2
                     ORDER BY (revision.payload->>'revision')::integer DESC LIMIT 1)
                 ) candidate
                ORDER BY candidate.priority
                LIMIT 1
             ) AS latest
            ORDER BY belief.belief_id`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          named.map((belief) => belief.actorId),
          named.map((belief) => belief.beliefId),
          inheritedOnly,
        ],
      );
      rows.push(...result.rows);
    }
    return (rows as { timeline_id: string; payload: BeliefRevisedPayload }[]).map((row) => ({
      timelineId: row.timeline_id,
      payload: row.payload,
    }));
  }

  /**
   * The belief revisions consolidation recorded on the scope's timeline, in each actor's stream order,
   * each with the last perception its actor had recorded before it (`RecordedMaintenance`).
   */
  async beliefMaintenance(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
  ): Promise<readonly RecordedMaintenance[]> {
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, scope, async () => {
        const result = await this.client.query(
          `SELECT revision.event_id, revision.actor_id, revision.schema_version,
                  revision.simulation_time::text AS simulation_time, revision.payload,
                  revision.payload_hash,
                  (SELECT perception.event_id FROM clockgrove.cognitive_events perception
                    WHERE perception.tenant_id = $1 AND perception.world_id = $2
                      AND perception.timeline_id = $3 AND perception.actor_id = revision.actor_id
                      AND perception.actor_sequence < revision.actor_sequence
                      AND perception.event_type = 'PerceptionRecorded'
                    ORDER BY perception.actor_sequence DESC LIMIT 1) AS after
             FROM clockgrove.cognitive_events revision
            WHERE revision.tenant_id = $1 AND revision.world_id = $2 AND revision.timeline_id = $3
              AND revision.event_type = 'BeliefRevised' AND revision.schema_version = 2
              AND revision.payload->'provenance'->>'acquisition' = 'consolidation'
            ORDER BY revision.actor_id, revision.actor_sequence`,
          [scope.tenantId, scope.worldId, scope.timelineId],
        );
        return (
          result.rows as {
            event_id: string;
            actor_id: string;
            schema_version: number;
            simulation_time: string;
            payload: CognitiveEventDraft["payload"];
            payload_hash: CognitiveEventDraft["payloadHash"];
            after: string | null;
          }[]
        ).map((row) => ({
          after: row.after,
          draft: {
            type: "BeliefRevised",
            eventId: decodeOpaqueId(row.event_id, "EventId"),
            actorId: row.actor_id,
            schemaVersion: row.schema_version,
            simulationTime: BigInt(row.simulation_time),
            privacyClass: "private_cognition",
            payload: row.payload,
            payloadHash: row.payload_hash,
          },
        }));
      }),
    );
  }

  /**
   * The relationship history the fold needs (`PerceptionStorePort.relationshipHistory`): for each edge
   * the actors hold, read from their current-relationship rows (`clockgrove.actor_relationships`, at
   * most `ACTOR_RELATIONSHIP_READ_LIMIT` per actor, by relationship ID) and each named edge, its
   * revisions from the last one before `from` (or from revision 1), ascending. One statement, which
   * starts at the edge's current row and follows `previousRevisionId` back, each step one primary key
   * lookup, so it reads the revisions it answers and none before them. An edge a
   * branch has not revised starts at its latest archived revision or, if none, the last revision
   * before the archived suffix. Only the untouched parent prefix is safe for the indexed lookup
   * (`clockgrove.actor_relationship_revision_at`) however many the parent has added since. Each step
   * names its row by ID alone and filters after: given the world or actor too, the planner may walk
   * their whole stream.
   */
  async relationshipHistory(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    request: {
      readonly actorIds: readonly string[];
      readonly decayBefore?: number;
      readonly touched: readonly { readonly actorId: string; readonly relationshipId: string }[];
      readonly from: number;
      readonly afterRelationshipId?: string;
    },
    inheritedOnly = false,
  ): Promise<
    readonly { readonly timelineId: string; readonly payload: RelationshipRevisedPayload }[]
  > {
    if (!request.actorIds.length && !request.touched.length && request.decayBefore === undefined)
      return [];
    return withClientTransaction(this.client, { authorization }, () =>
      asWorldOwner(this.client, authorization, scope, () =>
        this.relationshipHistoryInTransaction(scope, request, inheritedOnly),
      ),
    );
  }
  private async relationshipHistoryInTransaction(
    scope: PerceptionCursorScope,
    request: {
      readonly actorIds: readonly string[];
      readonly decayBefore?: number;
      readonly touched: readonly { readonly actorId: string; readonly relationshipId: string }[];
      readonly from: number;
      readonly afterRelationshipId?: string;
    },
    inheritedOnly = false,
  ): Promise<
    readonly { readonly timelineId: string; readonly payload: RelationshipRevisedPayload }[]
  > {
    if (
      request.actorIds.length === 0 &&
      request.touched.length === 0 &&
      request.decayBefore === undefined
    )
      return [];

    const result = await this.client.query(
      `WITH RECURSIVE ${COGNITIVE_OVERLAY_CTE}, touched AS (
             SELECT DISTINCT actor_id, relationship_id
               FROM unnest($5::text[], $6::text[]) AS named (actor_id, relationship_id)
           ), current AS (
             SELECT edge.timeline_id, edge.actor_id, edge.relationship_id, edge.payload
               FROM clockgrove.actor_relationships AS edge
              WHERE cardinality($4::text[] || $5::text[]) > 0
                AND edge.tenant_id = $1 AND edge.world_id = $2
                AND edge.timeline_id IN ($3, (SELECT parent_timeline_id FROM cognitive_cut))
                AND edge.actor_id = ANY ($4::text[] || $5::text[])
                  AND (edge.actor_id = ANY ($4::text[])
                    OR (edge.actor_id, edge.relationship_id) IN (SELECT * FROM touched))
           ), own AS (
             SELECT * FROM current WHERE timeline_id = $3 AND NOT $9::boolean
           ), parent_prefix AS (
             SELECT head.actor_id, least(head.actor_sequence, min(archived.actor_sequence) - 1) AS through_sequence
               FROM cognitive_heads AS head
               LEFT JOIN archived USING (actor_id)
              GROUP BY head.actor_id, head.actor_sequence
           ), inherited AS MATERIALIZED (
             SELECT edge.actor_id, edge.relationship_id,
                    clockgrove.actor_relationship_revision_at($1, $2, edge.timeline_id, edge.actor_id,
                      edge.relationship_id, prefix.through_sequence) AS event_id
               FROM current AS edge
               JOIN parent_prefix AS prefix ON prefix.actor_id = edge.actor_id
              WHERE edge.timeline_id <> $3
                AND (edge.actor_id, edge.relationship_id) NOT IN (
                  SELECT actor_id, relationship_id FROM own)
           ), pinned_edges AS (
             SELECT DISTINCT ON (actor_id,payload->>'relationshipId')
                    timeline_id, actor_id, payload->>'relationshipId' AS relationship_id, payload
               FROM archived
              WHERE event_type = 'RelationshipRevised' AND schema_version = 1
                AND (actor_id = ANY ($4::text[]) OR (actor_id,payload->>'relationshipId') IN (SELECT * FROM touched))
                AND (actor_id,payload->>'relationshipId') NOT IN (SELECT actor_id,relationship_id FROM own)
              ORDER BY actor_id,payload->>'relationshipId',actor_sequence DESC
           ), known AS (
             SELECT * FROM pinned_edges
             UNION ALL
             SELECT timeline_id, actor_id, relationship_id, payload FROM own
             UNION ALL
             SELECT at.timeline_id, inherited.actor_id, inherited.relationship_id, at.payload
               FROM inherited
              CROSS JOIN LATERAL (
                SELECT event.timeline_id, event.payload FROM cut_events AS event
                 WHERE event.tenant_id = $1 AND event.event_id = inherited.event_id LIMIT 1
              ) AS at
              WHERE (inherited.actor_id,inherited.relationship_id) NOT IN (SELECT actor_id,relationship_id FROM pinned_edges)
             UNION ALL
             SELECT at.timeline_id, at.actor_id, at.payload->>'relationshipId', at.payload
               FROM clockgrove.due_relationships($1,$2,$3,$11::bigint) AS due(id)
              CROSS JOIN LATERAL (
                SELECT event.timeline_id, event.actor_id, event.payload FROM cut_events AS event
                 WHERE event.tenant_id = $1 AND event.event_id = due.id LIMIT 1
              ) AS at
              WHERE NOT (at.actor_id = ANY ($4::text[]))
                AND (at.actor_id, at.payload->>'relationshipId') NOT IN (SELECT * FROM touched)
           ), edge AS (
             SELECT * FROM (
               SELECT known.*, row_number() OVER (PARTITION BY actor_id ORDER BY relationship_id) AS place
                 FROM known
                WHERE $10::text IS NULL OR relationship_id > $10
                   OR (actor_id, relationship_id) IN (SELECT * FROM touched)
             ) AS ranked
              WHERE place <= $8 OR (actor_id, relationship_id) IN (SELECT * FROM touched)
           ), revision AS (
             SELECT relationship_id, timeline_id, payload,
                    (payload->>'simulationTime')::bigint AS simulation_time,
                    payload->>'previousRevisionId' AS previous_id
               FROM edge
             UNION ALL
             SELECT later.relationship_id, at.*
               FROM revision AS later
              CROSS JOIN LATERAL (
                SELECT event.timeline_id, event.payload, event.simulation_time,
                       event.payload->>'previousRevisionId' AS previous_id
                  FROM cut_events AS event
                 WHERE event.tenant_id = $1 AND event.event_id = later.previous_id LIMIT 1
              ) AS at
              WHERE later.simulation_time >= $7::bigint
           )
           SELECT timeline_id, payload FROM revision
            ORDER BY relationship_id, (payload->>'revision')::integer`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        [...request.actorIds],
        request.touched.map((edge) => edge.actorId),
        request.touched.map((edge) => edge.relationshipId),
        request.from.toString(),
        ACTOR_RELATIONSHIP_READ_LIMIT,
        inheritedOnly,
        request.afterRelationshipId ?? null,
        request.decayBefore ?? null,
      ],
    );
    return (result.rows as { timeline_id: string; payload: RelationshipRevisedPayload }[]).map(
      (row) => ({ timelineId: row.timeline_id, payload: row.payload }),
    );
  }

  /**
   * An actor's current relationships on the scope's timeline, read from its current-relationship
   * rows (`clockgrove.actor_relationships`) without folding its cognitive stream: each the latest
   * revision of one edge, at most `ACTOR_RELATIONSHIP_READ_LIMIT`, by relationship ID. Read under the
   * caller's own ceiling: a caller without `private_cognition` reads none (row-level security).
   */
  async actorRelationships(
    authorization: RuntimeAuthorizationContext,
    scope: Omit<PerceptionCursorScope, "partitionId">,
    actorId: string,
  ): Promise<readonly RelationshipRevisedPayload[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT payload FROM clockgrove.actor_relationships
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND actor_id = $4
          ORDER BY relationship_id
          LIMIT $5`,
        [scope.tenantId, scope.worldId, scope.timelineId, actorId, ACTOR_RELATIONSHIP_READ_LIMIT],
      );
      return (result.rows as { payload: RelationshipRevisedPayload }[]).map((row) => row.payload);
    });
  }

  /**
   * In one transaction under the world owner's raised ceiling: locks the cursor row (inserting it at 0
   * when absent). When its `covered_sequence` is not `from`, or a command perceived was taken back
   * (`docs/protocols/undo.md`), writes nothing and answers "moved".
   * Otherwise records each perception once, at its actor's next sequence, and each episode a
   * perception formed once, after the episode validator admits it (`EpisodeRefusedError` otherwise,
   * with nothing committed), and each belief revision once with its belief's current-belief row
   * (`clockgrove.actor_beliefs`, migration 0095); each inserted belief revision and episode gets its
   * search row (`clockgrove.cognitive_search`, migration 0098); moves the cursor to `to` and answers
   * "recorded". Each relationship revision is recorded once with its edge's current-relationship row
   * (`clockgrove.actor_relationships`, issue 542).
   */
  async record(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    from: bigint,
    to: bigint,
    perceptions: readonly RecordedPerceptionRow[],
  ): Promise<"recorded" | "moved"> {
    return withClientTransaction(this.client, { authorization }, () =>
      this.recordInTransaction(authorization, scope, from, to, perceptions),
    );
  }

  /** Also used inside the private start transaction, before its world becomes visible. */
  async recordInTransaction(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    from: bigint,
    to: bigint,
    perceptions: readonly RecordedPerceptionRow[],
  ): Promise<"recorded" | "moved"> {
    if (to < from) throw new RangeError("the perception cursor does not move backward");
    verifyCognitiveEvents(
      perceptions.map((row) => row.draft),
      JOURNAL_EVENT_REGISTRY,
    );
    return asWorldOwner(this.client, authorization, scope, async () => {
      await this.client.query(
        `INSERT INTO clockgrove.perception_cursors
             (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
           VALUES ($1, $2, $3, $4, coalesce((
             SELECT (cursor->>'coveredSequence')::bigint
               FROM clockgrove.fork_manifests cut,
                    jsonb_array_elements(cut.manifest->'perceptionCursors') cursor
              WHERE cut.tenant_id=$1 AND cut.world_id=$2 AND cut.branch_timeline_id=$3
                AND cursor->>'partitionId'=$4), 0))
           ON CONFLICT (tenant_id, timeline_id, partition_id) DO NOTHING`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
      );
      const locked = await this.client.query(
        `SELECT at.covered_sequence::text AS covered_sequence, still.in_play
           FROM (SELECT clockgrove.commands_in_play($1, $2, $4::text[]) AS in_play OFFSET 0) AS still
           CROSS JOIN clockgrove.perception_cursors AS at
          WHERE at.tenant_id = $1 AND at.timeline_id = $2 AND at.partition_id = $3 FOR UPDATE OF at`,
        [
          scope.tenantId,
          scope.timelineId,
          scope.partitionId,
          [...new Set(perceptions.map((row) => row.commandId))],
        ],
      );
      if (coveredSequence(locked.rows) !== from) return "moved";
      // What was perceived of an act taken back meanwhile is not learned in the world gone back to.
      if ((locked.rows[0] as { in_play: boolean }).in_play !== true) return "moved";

      await this.writeDrafts(authorization, scope, perceptions);
      await this.client.query(
        `UPDATE clockgrove.perception_cursors
              SET covered_sequence = $4::bigint, updated_at = DEFAULT
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
        [scope.tenantId, scope.timelineId, scope.partitionId, to.toString()],
      );
      return "recorded";
    });
  }

  /**
   * Offers one episode for an actor, in one transaction under the world owner's raised ceiling: the
   * episode validator runs against the perceptions the actor holds, and a refusal throws
   * `EpisodeRefusedError` with nothing committed. A valid episode of an experience the actor already
   * remembers (same ID, or same source event) writes nothing and is `linked` to that one.
   */
  async proposeEpisode(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    proposal: RecordedPerceptionRow,
  ): Promise<EpisodeProposalResult> {
    if (proposal.draft.type !== "EpisodeRecorded") throw new TypeError("expected an episode");
    verifyCognitiveEvents([proposal.draft], JOURNAL_EVENT_REGISTRY);
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, scope, async () => {
        await this.lockActors(scope, [proposal]);
        const linked = await this.insertBatch(authorization, scope, [proposal]);
        return linked === undefined
          ? { status: "recorded", episodeId: proposal.draft.eventId }
          : { status: "linked", episodeId: linked };
      }),
    ) as Promise<EpisodeProposalResult>;
  }

  private async writeDrafts(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    perceptions: readonly RecordedPerceptionRow[],
  ) {
    await this.lockActors(scope, perceptions);
    for (let start = 0; start < perceptions.length; start += RECORD_BATCH)
      await this.insertBatch(authorization, scope, perceptions.slice(start, start + RECORD_BATCH));
  }

  private async lockActors(scope: PerceptionCursorScope, rows: readonly RecordedPerceptionRow[]) {
    const actors = [...new Set(rows.map(({ draft }) => draft.actorId))].sort();
    if (actors.length)
      await this.client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended(key, 0)) FROM unnest($1::text[]) AS key",
        [
          actors.map(
            (actorId) =>
              `cognitive:${scope.tenantId}:${scope.worldId}:${scope.timelineId}:${actorId}`,
          ),
        ],
      );
  }

  /** Read the fork cut once, then replay the page in order so no episode sees future perceptions. */
  private async admitEpisodes(
    scope: PerceptionCursorScope,
    rows: readonly RecordedPerceptionRow[],
  ) {
    const episodes = rows
      .filter(({ draft }) => draft.type === "EpisodeRecorded")
      .map(({ draft }) => {
        const payload = draft.payload as unknown as EpisodeRecordedPayload;
        return {
          actor: draft.actorId,
          source: payload.sourceEventId,
          cited: payload.perceptionIds,
        };
      });
    if (!episodes.length) return { accepted: rows, linked: undefined };
    const { rows: existing } = await this.client.query(
      `WITH proposed AS (SELECT * FROM jsonb_to_recordset($5::jsonb) AS p(actor text, source text)),
        ${namedCognitiveEventsCte(`ARRAY(
           SELECT unnest($4::text[])
           UNION ALL
           SELECT event_id FROM archived JOIN proposed
             ON actor_id=actor AND payload->>'sourceEventId'=source WHERE event_type='EpisodeRecorded'
           UNION ALL
           SELECT clockgrove.actor_episodes_of($1,$2,stream.timeline_id,actor,source)
             FROM proposed CROSS JOIN (SELECT $3::text UNION ALL SELECT parent_timeline_id FROM cognitive_cut)
               AS stream(timeline_id))`)}
        SELECT event_id, actor_id, event_type, schema_version, payload FROM named_events
        ORDER BY read_sequence`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        [...rows.map(({ draft }) => draft.eventId), ...episodes.flatMap(({ cited }) => cited)],
        JSON.stringify(episodes),
      ],
    );
    const held = new Map<string, HeldPerception>();
    const bySource = new Map<string, number>();
    const byId = new Map<string, number>();
    const ordered: string[] = [];
    const seen = new Set<string>();
    function remember(actor: string, id: string, source: string) {
      const position = ordered.push(id) - 1;
      byId.set(JSON.stringify([actor, id]), position);
      const key = JSON.stringify([actor, source]);
      if (!bySource.has(key)) bySource.set(key, position);
    }
    for (const event of existing as {
      event_id: string;
      actor_id: string;
      event_type: string;
      schema_version: number;
      payload: { sourceEventId: string };
    }[]) {
      seen.add(event.event_id);
      if (event.event_type === "PerceptionRecorded" && event.schema_version === 2)
        held.set(event.event_id, { actorId: event.actor_id, payload: event.payload });
      if (event.event_type === "EpisodeRecorded")
        remember(event.actor_id, event.event_id, event.payload.sourceEventId);
    }
    let linked: string | undefined;
    const accepted = rows.filter(({ draft }) => {
      const { actorId, eventId, payload } = draft;
      if (draft.type === "EpisodeRecorded") {
        const refusal = episodeRefusal(actorId, payload, held);
        if (refusal !== undefined) throw new EpisodeRefusedError(refusal);
        const { sourceEventId } = payload as unknown as EpisodeRecordedPayload;
        const prior =
          ordered[
            Math.min(
              bySource.get(JSON.stringify([actorId, sourceEventId])) ?? Infinity,
              byId.get(JSON.stringify([actorId, eventId])) ?? Infinity,
            )
          ];
        if (prior !== undefined) {
          linked = prior;
          return false;
        }
        remember(actorId, eventId, sourceEventId);
      }
      if (!seen.has(eventId) && draft.type === "PerceptionRecorded" && draft.schemaVersion === 2)
        held.set(eventId, draft);
      seen.add(eventId);
      return true;
    });
    return { accepted, linked };
  }

  /** Return the existing episode ID for a linked single proposal. */
  private async insertBatch(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    rows: readonly RecordedPerceptionRow[],
  ): Promise<string | undefined> {
    const { accepted, linked } = await this.admitEpisodes(scope, rows);
    if (!accepted.length) return linked;
    // A draft named twice is recorded where it stands first, as one at a time would.
    const seen = new Set<string>();
    const named = accepted.filter(
      ({ draft }) => !seen.has(draft.eventId) && seen.add(draft.eventId),
    );
    const inserted = await this.client.query(
      `WITH incoming AS MATERIALIZED (
         SELECT item.value AS draft, item.value->>'actorId' AS actor_id, item.ordinality AS place
           FROM ROWS FROM (jsonb_array_elements($4::jsonb), unnest($6::text[]))
                  WITH ORDINALITY AS item (value, event_id, ordinality)
          WHERE (SELECT true FROM clockgrove.cognitive_events AS recorded
                  WHERE recorded.tenant_id = $1 AND recorded.event_id = item.event_id) IS NULL
       ), head AS MATERIALIZED (
         SELECT actor.actor_id, coalesce((
                  SELECT event.actor_sequence FROM clockgrove.cognitive_events AS event
                   WHERE event.tenant_id = $1 AND event.world_id = $2 AND event.timeline_id = $3
                     AND event.actor_id = actor.actor_id
                   ORDER BY event.actor_sequence DESC LIMIT 1), 0) AS actor_sequence
           FROM (SELECT DISTINCT actor_id FROM incoming) AS actor
       ), decision AS MATERIALIZED (
         SELECT command_id, authority_decision_id FROM clockgrove.authority_decisions
          WHERE tenant_id = $1
            AND command_id = ANY(ARRAY(SELECT DISTINCT draft->>'commandId' FROM incoming))
       )
       INSERT INTO clockgrove.cognitive_events (
         tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
         schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id,
         command_id, authority_decision_id)
       SELECT $1, $2, $3, incoming.actor_id,
              head.actor_sequence + row_number() OVER (PARTITION BY incoming.actor_id ORDER BY place),
              draft->>'eventId', draft->>'type', (draft->>'schemaVersion')::integer,
              (draft->>'simulationTime')::bigint, draft->>'privacyClass', draft->'payload',
              draft->>'payloadHash', $5, draft->>'commandId', decision.authority_decision_id
         FROM incoming
         JOIN head ON head.actor_id = incoming.actor_id
         LEFT JOIN decision ON decision.command_id = draft->>'commandId'
        ORDER BY place
       ON CONFLICT (tenant_id, event_id) DO NOTHING
       RETURNING event_id`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        JSON.stringify(
          named.map(({ commandId, draft }) => ({
            ...draft,
            commandId,
            simulationTime: draft.simulationTime.toString(),
          })),
        ),
        authorization.principalId,
        named.map(({ draft }) => draft.eventId),
      ],
    );
    // Each edge moves to the last revision written: a statement may move a row only once.
    const latest = new Map<string, CognitiveEventDraft>();
    const written = new Set((inserted.rows as { event_id: string }[]).map((row) => row.event_id));
    const searchable: string[] = [];
    const beliefs: string[] = [];
    for (const { draft } of named) {
      if (!written.has(draft.eventId)) continue;
      if (draft.type === "BeliefRevised") beliefs.push(draft.eventId);
      if (
        draft.schemaVersion === 2 &&
        (draft.type === "EpisodeRecorded" || draft.type === "BeliefRevised")
      )
        searchable.push(draft.eventId);
      if (draft.type !== "RelationshipRevised") continue;
      const { relationshipId, revision } = draft.payload as unknown as RelationshipRevisedPayload;
      const key = JSON.stringify([draft.actorId, relationshipId]);
      const held = latest.get(key)?.payload as unknown as RelationshipRevisedPayload | undefined;
      if (held === undefined || held.revision < revision) latest.set(key, draft);
    }
    if (latest.size > 0)
      await this.projectRelationships(authorization, scope, [...latest.values()]);
    await Promise.all([
      searchable.length ? this.indexForSearch(scope, searchable) : undefined,
      beliefs.length
        ? this.client.query(
            `INSERT INTO clockgrove.actor_beliefs (
           tenant_id, world_id, timeline_id, actor_id, belief_id, revision, revision_event_id,
           confidence, status, payload, principal_id)
         SELECT DISTINCT ON (actor_id, payload->>'beliefId')
                tenant_id, world_id, timeline_id, actor_id, payload->>'beliefId',
                (payload->>'revision')::integer, event_id, (payload->>'confidence')::integer,
                payload->>'status', payload, principal_id
           FROM clockgrove.cognitive_events WHERE tenant_id=$1 AND event_id=ANY($2::text[])
          ORDER BY actor_id, payload->>'beliefId', (payload->>'revision')::integer DESC, actor_sequence
         ON CONFLICT (tenant_id, timeline_id, actor_id, belief_id) DO UPDATE
           SET revision = EXCLUDED.revision, revision_event_id = EXCLUDED.revision_event_id,
               confidence = EXCLUDED.confidence, status = EXCLUDED.status,
               payload = EXCLUDED.payload, principal_id = EXCLUDED.principal_id,
               updated_at = DEFAULT
         WHERE actor_beliefs.revision < EXCLUDED.revision`,
            [scope.tenantId, beliefs],
          )
        : undefined,
    ]);
    return linked;
  }

  /**
   * Moves each edge's current-relationship row to its revision, in the transaction that inserted the
   * revision (the row policy admits no other); an older revision never moves it back.
   */
  private async projectRelationships(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    drafts: readonly CognitiveEventDraft[],
  ): Promise<void> {
    await this.client.query(
      `INSERT INTO clockgrove.actor_relationships (
         tenant_id, world_id, timeline_id, actor_id, relationship_id, to_actor_id, relationship_type,
         revision, revision_event_id, magnitude, payload, principal_id)
       SELECT $1, $2, $3, draft->>'actorId', draft->'payload'->>'relationshipId',
              draft->'payload'->>'toActorId', draft->'payload'->>'type',
              (draft->'payload'->>'revision')::integer, draft->>'eventId',
              (draft->'payload'->>'magnitude')::integer, draft->'payload', $5
         FROM jsonb_array_elements($4::jsonb) AS draft
       ON CONFLICT (tenant_id, timeline_id, actor_id, relationship_id) DO UPDATE
         SET revision = EXCLUDED.revision, revision_event_id = EXCLUDED.revision_event_id,
             magnitude = EXCLUDED.magnitude, payload = EXCLUDED.payload,
             principal_id = EXCLUDED.principal_id, updated_at = DEFAULT
       WHERE actor_relationships.revision < EXCLUDED.revision`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        JSON.stringify(
          drafts.map(({ actorId, eventId, payload }) => ({ actorId, eventId, payload })),
        ),
        authorization.principalId,
      ],
    );
  }

  /**
   * Writes the search projection row of a belief revision or episode this transaction just inserted
   * (the row policy admits no other), as migration 0098's journal rendering
   * (`clockgrove.cognitive_search_journal`) gives it, the rows its backfill and any rebuild write.
   */
  private async indexForSearch(
    scope: PerceptionCursorScope,
    eventIds: readonly string[],
  ): Promise<void> {
    await this.client.query(
      `INSERT INTO clockgrove.cognitive_search (
         tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind, source_id,
         revision, epistemic, content, byte_length, source_hash, principal_id)
       SELECT tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind,
              source_id, revision, epistemic, content, byte_length, source_hash, principal_id
         FROM clockgrove.cognitive_search_journal
        WHERE tenant_id = $1 AND event_id = ANY($2::text[])`,
      [scope.tenantId, eventIds],
    );
  }
}
