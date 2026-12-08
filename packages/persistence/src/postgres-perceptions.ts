import type { HeldPerception, RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  ACTOR_RELATIONSHIP_READ_LIMIT,
  EpisodeRefusedError,
  episodeRefusal,
  type GuideReading,
  JOURNAL_EVENT_REGISTRY,
  learnGuideReading,
  verifyCognitiveEvents,
  type WorldCommandPerceptions,
} from "@clockgrove/application";
import type {
  BeliefRevisedPayload,
  CognitiveEventDraft,
  RelationshipRevisedPayload,
} from "@clockgrove/contracts";

import { COGNITIVE_OVERLAY_CTE } from "./postgres-cognitive-overlay.js";
import { asWorldOwner } from "./postgres-partition-cognition.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

const GUIDE_READING_COLUMNS = `actor_id AS "actorId",author_id AS "authorId",share_id AS "shareId",share_sequence::float8 AS "shareSequence",
          space_id AS "spaceId",source_revision::float8 AS "throughRevision",simulation_time::float8 AS "simulationTime",
          session_id,run_id,claims`;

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

/**
 * The perception write path over `clockgrove.cognitive_events` and `clockgrove.perception_cursors`
 * (migration 0091). The caller is the world's system principal; the database admits each row only for
 * that principal citing an allowed decision of the same world and timeline.
 */
export class PostgreSqlPerceptionStore {
  constructor(private readonly client: PostgreSqlClient) {}

  /** The partition sequence through which perceptions are recorded; undefined with no cursor row. */
  async cursor(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
  ): Promise<bigint | undefined> {
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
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
   * The latest stored revision of each named belief on the scope's timeline, as the belief fold takes
   * its history (`BeliefHistoryRevision`): one row per belief, however many revisions it has, so the
   * read does not grow with the world's age. One statement, one index probe per belief
   * (`cognitive_events_belief_history`, migration 0095).
   */
  async beliefHistory(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    beliefs: readonly { readonly actorId: string; readonly beliefId: string }[],
    inheritedOnly = false,
  ): Promise<readonly { readonly timelineId: string; readonly payload: BeliefRevisedPayload }[]> {
    if (beliefs.length === 0) return [];
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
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
                      JOIN clockgrove.cognitive_events revision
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
            beliefs.map((belief) => belief.actorId),
            beliefs.map((belief) => belief.beliefId),
            inheritedOnly,
          ],
        );
        return (result.rows as { timeline_id: string; payload: BeliefRevisedPayload }[]).map(
          (row) => ({ timelineId: row.timeline_id, payload: row.payload }),
        );
      }),
    );
  }

  /**
   * The relationship history the fold needs (`PerceptionStorePort.relationshipHistory`): for each edge
   * the actors hold, read from their current-relationship rows (`clockgrove.actor_relationships`, at
   * most `ACTOR_RELATIONSHIP_READ_LIMIT` per actor, by relationship ID) and each named edge, its
   * revisions from the last one before `from` (or from revision 1), ascending. One statement; each
   * edge is one probe of `cognitive_events_relationship_history` for its last revision before `from`
   * and one range of it from there, so the read does not grow with the edge's age.
   */
  async relationshipHistory(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    request: {
      readonly actorIds: readonly string[];
      readonly touched: readonly { readonly actorId: string; readonly relationshipId: string }[];
      readonly from: number;
    },
    inheritedOnly = false,
  ): Promise<
    readonly { readonly timelineId: string; readonly payload: RelationshipRevisedPayload }[]
  > {
    if (request.actorIds.length === 0 && request.touched.length === 0) return [];
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
        const result = await this.client.query(
          `WITH ${COGNITIVE_OVERLAY_CTE}, edge AS (
             SELECT held.actor_id, held.relationship_id
               FROM unnest($4::text[]) AS actor (actor_id)
               CROSS JOIN LATERAL (
                 SELECT current.actor_id, current.relationship_id
                   FROM clockgrove.actor_relationships AS current
                  WHERE current.tenant_id = $1 AND current.timeline_id = $3
                    AND current.actor_id = actor.actor_id
                 UNION
                 SELECT inherited.actor_id, inherited.payload->>'relationshipId' AS relationship_id
                   FROM cognitive_overlay inherited
                  WHERE inherited.timeline_id <> $3 AND inherited.actor_id = actor.actor_id
                    AND inherited.event_type = 'RelationshipRevised' AND inherited.schema_version = 1
                  ORDER BY relationship_id
                  LIMIT $8
               ) AS held
             UNION
             SELECT touched.actor_id, touched.relationship_id
               FROM unnest($5::text[], $6::text[]) AS touched (actor_id, relationship_id)
           )
           SELECT revision.timeline_id, revision.payload
             FROM edge
             CROSS JOIN LATERAL (
               SELECT event.timeline_id, event.payload, (event.payload->>'revision')::integer AS number
                 FROM cognitive_overlay AS event
                WHERE (NOT $9::boolean OR event.timeline_id <> $3) AND event.actor_id = edge.actor_id
                  AND event.payload->>'relationshipId' = edge.relationship_id
                  AND event.event_type = 'RelationshipRevised' AND event.schema_version = 1
                  AND (event.payload->>'revision')::integer >= coalesce((
                    SELECT (before.payload->>'revision')::integer
                      FROM cognitive_overlay AS before
                     WHERE (NOT $9::boolean OR before.timeline_id <> $3) AND before.actor_id = edge.actor_id
                       AND before.payload->>'relationshipId' = edge.relationship_id
                       AND before.event_type = 'RelationshipRevised' AND before.schema_version = 1
                       AND before.simulation_time < $7::bigint
                     ORDER BY (before.payload->>'revision')::integer DESC
                     LIMIT 1), 1)
             ) AS revision
            ORDER BY edge.relationship_id, revision.number`,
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
          ],
        );
        return (result.rows as { timeline_id: string; payload: RelationshipRevisedPayload }[]).map(
          (row) => ({ timelineId: row.timeline_id, payload: row.payload }),
        );
      }),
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
   * when absent). When its `covered_sequence` is not `from`, writes nothing and answers "moved".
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
    if (to < from) throw new RangeError("the perception cursor does not move backward");
    verifyCognitiveEvents(
      perceptions.map((row) => row.draft),
      JOURNAL_EVENT_REGISTRY,
    );
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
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
          `SELECT covered_sequence::text AS covered_sequence FROM clockgrove.perception_cursors
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3 FOR UPDATE`,
          [scope.tenantId, scope.timelineId, scope.partitionId],
        );
        if (coveredSequence(locked.rows) !== from) return "moved";

        const lockedActors = new Set<string>();
        for (const row of perceptions) {
          if (!lockedActors.has(row.draft.actorId)) {
            lockedActors.add(row.draft.actorId);
            await this.lockActor(scope, row.draft.actorId);
          }
          const inserted = await this.insert(authorization, scope, row);
          if (inserted !== undefined && row.draft.type === "BeliefRevised")
            await this.projectBelief(authorization, scope, row.draft);
          if (inserted !== undefined && row.draft.type === "RelationshipRevised")
            await this.projectRelationship(authorization, scope, row.draft);
        }
        await this.client.query(
          `UPDATE clockgrove.perception_cursors
              SET covered_sequence = $4::bigint, updated_at = DEFAULT
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
          [scope.tenantId, scope.timelineId, scope.partitionId, to.toString()],
        );
        return "recorded";
      }),
    );
  }

  /** The first completed reading boundary on a requested replay page, in live processing order. */
  async replayGuideReadings(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    from: bigint,
    to: bigint,
  ) {
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
        const result = await this.client.query(
          `SELECT ${GUIDE_READING_COLUMNS},applied_sequence::text AS sequence FROM clockgrove.guide_readings
          WHERE (tenant_id,world_id,timeline_id,partition_id)=($1,$2,$3,$4) AND state='processed' AND applied_sequence=(
            SELECT min(applied_sequence) FROM clockgrove.guide_readings WHERE (tenant_id,world_id,timeline_id,partition_id)=($1,$2,$3,$4)
              AND state='processed' AND applied_sequence BETWEEN $5::bigint AND $6::bigint)
          ORDER BY source_revision,run_id`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.partitionId,
            from.toString(),
            to.toString(),
          ],
        );
        const rows = result.rows as (GuideReading & { sequence: string })[];
        return rows[0] === undefined
          ? undefined
          : { sequence: BigInt(rows[0].sequence), readings: rows };
      }),
    );
  }

  /** Consume only completed, sealed guide reads eligible at this physical cut. The reader's
   * cognition and completion marker commit together and serialize with physical perception writes. */
  async recordGuideReadings(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    commandId: string,
    through: bigint,
    policies: WorldCommandPerceptions,
  ): Promise<number> {
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
        const key = [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId];
        const pending = await this.client.query(
          `SELECT ${GUIDE_READING_COLUMNS} FROM clockgrove.guide_readings
         WHERE (tenant_id,world_id,timeline_id,partition_id)=($1,$2,$3,$4) AND state='read' AND covered_sequence<=$5::bigint
         ORDER BY source_revision,run_id LIMIT 16 FOR UPDATE SKIP LOCKED`,
          [...key, through.toString()],
        );
        let recorded = 0;
        for (const reading of pending.rows as (GuideReading & {
          session_id: string;
          run_id: string;
        })[]) {
          await this.lockActor(scope, reading.actorId);
          const supplied = [scope.tenantId, scope.worldId, scope.timelineId, reading.actorId];
          const existing = await this.client.query(
            `SELECT 1 FROM clockgrove.cognitive_events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4
             AND event_type='EpisodeRecorded' AND payload->>'sourceEventId'=$5 LIMIT 1`,
            [...supplied, reading.shareId],
          );
          if (existing.rows.length === 0) {
            const prior = await this.client.query(
              `WITH ${COGNITIVE_OVERLAY_CTE} SELECT DISTINCT ON (payload->>'beliefId') timeline_id AS "timelineId",payload
              FROM cognitive_overlay WHERE actor_id=$4 AND event_type='BeliefRevised' AND schema_version=2
               AND payload->'proposition'->>'subject'=ANY($5::text[]) ORDER BY payload->>'beliefId',(payload->>'revision')::int DESC`,
              [...supplied, reading.claims.map((c) => c.subject)],
            );
            const trust = await this.client.query(
              `WITH ${COGNITIVE_OVERLAY_CTE} SELECT timeline_id AS "timelineId",payload FROM cognitive_overlay
              WHERE actor_id=$4 AND event_type='RelationshipRevised' AND payload->>'type'='trust' AND payload->>'fromActorId'=$4
                AND payload->>'toActorId'=$5 AND simulation_time<=$6::bigint
                AND coalesce((jsonb_path_query_first(payload,'$.provenance.sources[*] ? (@.kind == "event").revision')#>>'{}')::bigint,0)<=$7::bigint
              ORDER BY (payload->>'revision')::int DESC LIMIT 1`,
              [...supplied, reading.authorId, reading.simulationTime, reading.throughRevision],
            );
            const drafts = learnGuideReading(
              reading,
              scope,
              commandId,
              policies,
              prior.rows as { timelineId: string; payload: BeliefRevisedPayload }[],
              trust.rows as { timelineId: string; payload: RelationshipRevisedPayload }[],
            );
            verifyCognitiveEvents(drafts, JOURNAL_EVENT_REGISTRY);
            for (const draft of drafts) {
              const inserted = await this.insert(authorization, scope, { commandId, draft });
              if (inserted !== undefined && draft.type === "BeliefRevised")
                await this.projectBelief(authorization, scope, draft);
            }
            recorded += drafts.length;
          }
          await this.client.query(
            "UPDATE clockgrove.guide_readings SET state='processed',applied_sequence=$4::bigint WHERE tenant_id=$1 AND session_id=$2 AND run_id=$3 AND state='read'",
            [scope.tenantId, reading.session_id, reading.run_id, (through + 1n).toString()],
          );
        }
        return recorded;
      }),
    );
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
      asWorldOwner(this.client, authorization, async () => {
        await this.lockActor(scope, proposal.draft.actorId);
        return this.insert(authorization, scope, proposal);
      }),
    ) as Promise<EpisodeProposalResult>;
  }

  /**
   * Moves the belief's current-belief row to this revision, in the transaction that inserted the
   * revision (the row policy admits no other); an older revision never moves it back.
   */
  private async projectBelief(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    draft: CognitiveEventDraft,
  ): Promise<void> {
    const payload = draft.payload as unknown as BeliefRevisedPayload;
    await this.client.query(
      `INSERT INTO clockgrove.actor_beliefs (
         tenant_id, world_id, timeline_id, actor_id, belief_id, revision, revision_event_id,
         confidence, status, payload, principal_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
       ON CONFLICT (tenant_id, timeline_id, actor_id, belief_id) DO UPDATE
         SET revision = EXCLUDED.revision, revision_event_id = EXCLUDED.revision_event_id,
             confidence = EXCLUDED.confidence, status = EXCLUDED.status,
             payload = EXCLUDED.payload, principal_id = EXCLUDED.principal_id,
             updated_at = DEFAULT
       WHERE actor_beliefs.revision < EXCLUDED.revision`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        draft.actorId,
        payload.beliefId,
        payload.revision,
        draft.eventId,
        payload.confidence,
        payload.status,
        JSON.stringify(draft.payload),
        authorization.principalId,
      ],
    );
  }

  /**
   * Moves the edge's current-relationship row to this revision, in the transaction that inserted the
   * revision (the row policy admits no other); an older revision never moves it back.
   */
  private async projectRelationship(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    draft: CognitiveEventDraft,
  ): Promise<void> {
    const payload = draft.payload as unknown as RelationshipRevisedPayload;
    await this.client.query(
      `INSERT INTO clockgrove.actor_relationships (
         tenant_id, world_id, timeline_id, actor_id, relationship_id, to_actor_id, relationship_type,
         revision, revision_event_id, magnitude, payload, principal_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
       ON CONFLICT (tenant_id, timeline_id, actor_id, relationship_id) DO UPDATE
         SET revision = EXCLUDED.revision, revision_event_id = EXCLUDED.revision_event_id,
             magnitude = EXCLUDED.magnitude, payload = EXCLUDED.payload,
             principal_id = EXCLUDED.principal_id, updated_at = DEFAULT
       WHERE actor_relationships.revision < EXCLUDED.revision`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        draft.actorId,
        payload.relationshipId,
        payload.toActorId,
        payload.type,
        payload.revision,
        draft.eventId,
        payload.magnitude,
        JSON.stringify(draft.payload),
        authorization.principalId,
      ],
    );
  }

  /**
   * Writes the search projection row of a belief revision or episode this transaction just inserted
   * (the row policy admits no other), as migration 0098's journal rendering
   * (`clockgrove.cognitive_search_journal`) gives it, the rows its backfill and any rebuild write.
   */
  private async indexForSearch(scope: PerceptionCursorScope, eventId: string): Promise<void> {
    await this.client.query(
      `INSERT INTO clockgrove.cognitive_search (
         tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind, source_id,
         revision, epistemic, content, byte_length, source_hash, principal_id)
       SELECT tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind,
              source_id, revision, epistemic, content, byte_length, source_hash, principal_id
         FROM clockgrove.cognitive_search_journal
        WHERE tenant_id = $1 AND event_id = $2`,
      [scope.tenantId, eventId],
    );
  }

  private async lockActor(scope: PerceptionCursorScope, actorId: string): Promise<void> {
    await this.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `cognitive:${scope.tenantId}:${scope.worldId}:${scope.timelineId}:${actorId}`,
    ]);
  }

  /**
   * Inserts one cognitive event once. An episode is validated first, then links to the actor's
   * earlier episode of the same experience, if any, instead of being inserted. A version-2 belief
   * revision or episode this call inserts gets its search projection row too.
   */
  private async insert(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    { commandId, draft }: RecordedPerceptionRow,
  ): Promise<EpisodeProposalResult | undefined> {
    if (draft.type === "EpisodeRecorded") {
      const payload = draft.payload as { perceptionIds?: unknown; sourceEventId?: unknown };
      const cited = Array.isArray(payload.perceptionIds)
        ? payload.perceptionIds.filter((id): id is string => typeof id === "string")
        : [];
      const held = await this.client.query(
        `WITH ${COGNITIVE_OVERLAY_CTE}
         SELECT event_id, actor_id, payload FROM cognitive_overlay
          WHERE tenant_id = $1 AND world_id = $2
            AND event_type = 'PerceptionRecorded' AND schema_version = 2 AND event_id = ANY($4::text[])`,
        [scope.tenantId, scope.worldId, scope.timelineId, cited],
      );
      const perceptions = new Map<string, HeldPerception>(
        (held.rows as { event_id: string; actor_id: string; payload: unknown }[]).map((row) => [
          row.event_id,
          { actorId: row.actor_id, payload: row.payload },
        ]),
      );
      const refused = episodeRefusal(draft.actorId, draft.payload, perceptions);
      if (refused !== undefined) throw new EpisodeRefusedError(refused);
      const linked = await this.client.query(
        // Two index lookups: the episode's ID (the primary key) and the actor's episode of the same
        // source event (`cognitive_events_episode_source`, migration 0093).
        `WITH ${COGNITIVE_OVERLAY_CTE}
         SELECT event_id FROM (
           SELECT event_id, read_sequence FROM cognitive_overlay
            WHERE tenant_id = $1 AND event_id = $5 AND world_id = $2
              AND actor_id = $4 AND event_type = 'EpisodeRecorded'
           UNION ALL
           SELECT event_id, read_sequence FROM cognitive_overlay
            WHERE tenant_id = $1 AND world_id = $2 AND actor_id = $4
              AND event_type = 'EpisodeRecorded' AND payload->>'sourceEventId' = $6
         ) AS earlier
          ORDER BY read_sequence LIMIT 1`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          draft.actorId,
          draft.eventId,
          String(payload.sourceEventId),
        ],
      );
      const first = (linked.rows[0] as { event_id?: string } | undefined)?.event_id;
      if (first !== undefined) return { status: "linked", episodeId: first };
    } else {
      // Checked first so a repeated perception takes no sequence number.
      const existing = await this.client.query(
        "SELECT 1 FROM clockgrove.cognitive_events WHERE tenant_id = $1 AND event_id = $2",
        [scope.tenantId, draft.eventId],
      );
      if (existing.rows.length > 0) return undefined;
    }
    const inserted = await this.client.query(
      `INSERT INTO clockgrove.cognitive_events (
         tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
         schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id,
         command_id, authority_decision_id)
       SELECT $1, $2, $3, $4, coalesce(max(actor_sequence), 0) + 1, $5, $6, $7, $8::bigint, $9,
              $10::jsonb, $11, $12, $13,
              (SELECT authority_decision_id FROM clockgrove.authority_decisions
                WHERE tenant_id = $1 AND command_id = $13)
         FROM clockgrove.cognitive_events
        WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND actor_id = $4
       ON CONFLICT (tenant_id, event_id) DO NOTHING
       RETURNING event_id`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        draft.actorId,
        draft.eventId,
        draft.type,
        draft.schemaVersion,
        draft.simulationTime.toString(),
        draft.privacyClass,
        JSON.stringify(draft.payload),
        draft.payloadHash,
        authorization.principalId,
        commandId,
      ],
    );
    if (
      inserted.rows.length > 0 &&
      draft.schemaVersion === 2 &&
      (draft.type === "BeliefRevised" || draft.type === "EpisodeRecorded")
    )
      await this.indexForSearch(scope, draft.eventId);
    // An episode's status is its proposal's answer; any other draft answers that it was inserted.
    return { status: "recorded", episodeId: draft.eventId };
  }
}
