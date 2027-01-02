import {
  type ArtifactStore,
  decodeCanonicalNode,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import {
  type BoundPolicyEvaluation,
  type BrowserScope,
  type CommandId,
  ContractDecodeError,
  DECISION_COGNITION_PAGE_SIZE,
  type DecisionCognitionEpisode,
  type DecisionCognitionPerception,
  type DecisionCognitionPolicy,
  type DecisionCognitionRevision,
  type DecisionCognitionView,
  decodeBeliefRevised,
  decodeEpisodeRecorded,
  decodeOpaqueId,
  decodePerceptionRecorded,
  decodeRelationshipRevised,
  type EventId,
} from "@clockgrove/contracts";

import { COGNITIVE_OVERLAY_CTE, cutEventsCte } from "./postgres-cognitive-overlay.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

type Row = Readonly<Record<string, unknown>>;

/** The available page of a decision's chain; the withheld answer is the inspector's. */
export type DecisionCognitionPage = Extract<DecisionCognitionView, { status: "available" }>;

/** No read record of the scope matches: an unknown command, draft and another scope's are alike. */
export class DecisionNotFoundError extends Error {
  constructor() {
    super("decision not found");
    this.name = "DecisionNotFoundError";
  }
}

/** A stored row the chain needs is missing, malformed or does not link to the one before it. */
export class DecisionCognitionIntegrityError extends Error {
  constructor(readonly reason: "record" | "revision" | "episode" | "perception") {
    super(`decision cognition chain failed verification: ${reason}`);
    this.name = "DecisionCognitionIntegrityError";
  }
}

const LEARNED_BELIEF = "learned:belief:";

interface ReadRevision {
  readonly ref: string;
  readonly beliefId: string;
  readonly revision: number;
}

/** The learned belief refs a read record names, in its order; scripted and memory refs start none. */
function readRevisions(document: unknown): readonly ReadRevision[] {
  let decoded: unknown;
  try {
    decoded = decodeCanonicalNode(document);
  } catch (error) {
    if (error instanceof Error) throw new DecisionCognitionIntegrityError("record");
    throw error;
  }
  const reads = (decoded as { reads?: unknown } | null)?.reads;
  if (!Array.isArray(reads)) throw new DecisionCognitionIntegrityError("record");
  const found: ReadRevision[] = [];
  for (const entry of reads as readonly { ref?: unknown; kind?: unknown }[]) {
    if (entry.kind !== "belief" || typeof entry.ref !== "string") continue;
    if (entry.ref.startsWith(LEARNED_BELIEF)) found.push(readRevision(entry.ref));
  }
  return found;
}

function readRevision(ref: string): ReadRevision {
  const at = ref.lastIndexOf("@");
  const revision = Number(ref.slice(at + 1));
  if (at < 0 || !Number.isSafeInteger(revision) || revision < 1)
    throw new DecisionCognitionIntegrityError("record");
  return { ref, beliefId: ref.slice("learned:".length, at), revision };
}

/**
 * The page's slice of the walk: for each read ref in order, the read revision and then each earlier
 * one down to 1, cut at `page * DECISION_COGNITION_PAGE_SIZE`. Computed from the revision numbers,
 * which are contiguous from 1 (`packages/kernel/docs/beliefs.md`), so no earlier page is read.
 */
function pageOf(reads: readonly ReadRevision[], page: number) {
  const from = page * DECISION_COGNITION_PAGE_SIZE;
  const to = from + DECISION_COGNITION_PAGE_SIZE;
  const items: { readonly read: ReadRevision; readonly revision: number }[] = [];
  let offset = 0;
  for (const read of reads) {
    const end = offset + read.revision;
    for (let index = Math.max(offset, from); index < Math.min(end, to); index += 1)
      items.push({ read, revision: read.revision - (index - offset) });
    offset = end;
  }
  return { items, nextPage: offset > to ? page + 1 : null };
}

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

function payloadOf(row: Row): Readonly<Record<string, unknown>> {
  const value = row.payload;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new TypeError("PostgreSQL returned a malformed payload");
  return value as Readonly<Record<string, unknown>>;
}

/** The timelines whose cognition a timeline's actor sees, each up to its fork cut. */
interface Visible {
  readonly timelineIds: readonly string[];
  readonly throughSequences: readonly string[];
}

/**
 * The actor's visible cognition on a timeline (`packages/kernel/docs/beliefs.md`): all of its own
 * rows, and on each fork ancestor the rows up to the cut its child's fork manifest recorded (0096,
 * the actor's head in `cognitiveHeads`; none when it had no stream there). The rule
 * `actor_memory_scope` (0098) applies to a turn. A sibling branch is never an ancestor.
 */
const VISIBLE = `WITH RECURSIVE ancestry (timeline_id, through_sequence) AS (
    SELECT $3::text, 9223372036854775807::bigint
    UNION
    SELECT parent.timeline_id, coalesce((
             SELECT (head ->> 'actorSequence')::bigint
               FROM jsonb_array_elements(manifest.manifest -> 'cognitiveHeads') AS listed (head)
              WHERE head ->> 'actorId' = $4), 0)
      FROM ancestry
      JOIN clockgrove.timelines AS child
        ON child.tenant_id = $1 AND child.world_id = $2 AND child.timeline_id = ancestry.timeline_id
      JOIN clockgrove.timelines AS parent
        ON parent.tenant_id = child.tenant_id AND parent.world_id = child.world_id
       AND parent.timeline_id = child.parent_timeline_id
      LEFT JOIN clockgrove.fork_manifests AS manifest
        ON manifest.tenant_id = child.tenant_id AND manifest.world_id = child.world_id
       AND manifest.branch_timeline_id = child.timeline_id
       AND manifest.parent_timeline_id = parent.timeline_id
  )
  SELECT coalesce(array_agg(timeline_id), '{}') AS timeline_ids,
         coalesce(array_agg(through_sequence::text), '{}') AS through_sequences
    FROM ancestry`;

/**
 * Reads one routine decision's cognition chain (issue 499) under the caller's own authorization,
 * which must hold `private_cognition` for any row to be visible (RLS on every table read). One
 * transaction of five statements, whatever the history: the decision's read record
 * (`decision_cognition_reads` by its key, in the scope's world, timeline and space), the actor's
 * visible timelines (its own and its fork ancestors up to their cuts, so a branch decision walks
 * back into the revisions it inherits), the page's belief revisions on them
 * (`cognitive_events_belief_history`), their episodes and those episodes' perceptions (each by
 * event ID). At most `DECISION_COGNITION_PAGE_SIZE` revisions a page.
 */
export class PostgreSqlDecisionCognitionReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly artifacts?: ArtifactStore | (() => Promise<ArtifactStore>),
  ) {}

  /** Current projections on the main timeline, pinned parent plus local revisions on forks. */
  resident(authorization: RuntimeAuthorizationContext, scope: BrowserScope, actorId: string) {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" },
      async () => {
        const rows = await this.client.query(
          `WITH ${COGNITIVE_OVERLAY_CTE}, inherited AS (
        SELECT DISTINCT ON (event_type,coalesce(payload->>'beliefId',payload->>'relationshipId'))
          event_type,payload FROM cognitive_overlay
        WHERE EXISTS (SELECT 1 FROM cognitive_cut) AND actor_id=$4
          AND ((event_type='BeliefRevised' AND schema_version=2) OR event_type='RelationshipRevised')
        ORDER BY event_type,coalesce(payload->>'beliefId',payload->>'relationshipId'),read_sequence DESC
      )
      SELECT * FROM inherited
      UNION ALL SELECT 'BeliefRevised',payload FROM clockgrove.actor_beliefs
      WHERE NOT EXISTS (SELECT 1 FROM cognitive_cut) AND tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4
      UNION ALL SELECT 'RelationshipRevised',payload FROM clockgrove.actor_relationships
      WHERE NOT EXISTS (SELECT 1 FROM cognitive_cut) AND tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4`,
          [scope.tenantId, scope.worldId, scope.timelineId, actorId],
        );
        const beliefs = [];
        const relationships = [];
        for (const row of rows.rows as Row[]) {
          if (row.event_type === "BeliefRevised") beliefs.push(decodeBeliefRevised(row.payload));
          else relationships.push(decodeRelationshipRevised(row.payload));
        }
        const visible = await this.visible(scope, actorId);
        const episodes = await this.episodes(
          visible,
          scope,
          beliefs.map((b) => b.episodeId),
        );
        return { beliefs, relationships, episodes };
      },
    );
  }

  page(
    authorization: RuntimeAuthorizationContext,
    scope: BrowserScope,
    commandId: CommandId,
    draftIndex: number,
    page: number,
  ): Promise<DecisionCognitionPage> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const recorded = await this.client.query(
        `SELECT reads.object_id, reads.document
           FROM clockgrove.decision_cognition_reads AS reads
           JOIN clockgrove.timeline_partitions AS partition
             ON partition.tenant_id = reads.tenant_id AND partition.timeline_id = reads.timeline_id
            AND partition.partition_id = reads.partition_id
          WHERE reads.tenant_id = $1 AND reads.command_id = $2 AND reads.draft_index = $3
            AND partition.world_id = $4 AND partition.timeline_id = $5 AND partition.space_id = $6`,
        [scope.tenantId, commandId, draftIndex, scope.worldId, scope.timelineId, scope.spaceId],
      );
      const record = recorded.rows[0] as Row | undefined;
      if (record === undefined) throw new DecisionNotFoundError();
      const objectId = text(record, "object_id");
      const { items, nextPage } = pageOf(readRevisions(record.document), page);
      const revisions =
        items.length === 0
          ? []
          : await this.revisions(scope, await this.visible(scope, objectId), objectId, items);
      const decoded = decodeCanonicalNode(record.document) as { evaluationId?: string };
      return {
        evaluationId: decoded.evaluationId,
        view: {
          version: 1 as const,
          status: "available" as const,
          privacyClass: "private_cognition" as const,
          commandId,
          draftIndex,
          objectId,
          page,
          pageSize: DECISION_COGNITION_PAGE_SIZE as typeof DECISION_COGNITION_PAGE_SIZE,
          nextPage,
          revisions,
        },
      };
    }).then(async ({ view, evaluationId }) => {
      if (evaluationId === undefined) return view;
      const linked = await this.policyPage(authorization, scope, page, { evaluationId });
      return { ...view, ...linked };
    });
  }

  /** The chain behind one act on a belief, from the belief revision its event names. */
  actPage(
    authorization: RuntimeAuthorizationContext,
    scope: BrowserScope,
    eventId: EventId,
    page: number,
  ): Promise<DecisionCognitionPage> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const acted = await this.client.query(
        `SELECT event.payload
           FROM clockgrove.events AS event
           JOIN clockgrove.timeline_partitions AS partition
             ON partition.tenant_id = event.tenant_id AND partition.world_id = event.world_id
            AND partition.timeline_id = event.timeline_id
            AND partition.partition_id = event.partition_id
          WHERE event.tenant_id = $1 AND event.event_id = $2 AND event.event_type = 'belief.acted'
            AND event.world_id = $3 AND event.timeline_id = $4 AND partition.space_id = $5`,
        [scope.tenantId, eventId, scope.worldId, scope.timelineId, scope.spaceId],
      );
      const row = acted.rows[0] as Row | undefined;
      if (row === undefined) throw new DecisionNotFoundError();
      const kernelEvent = decodeCanonicalNode(payloadOf(row).kernelEvent) as {
        payload?: { beliefRef?: unknown; actorId?: unknown };
      } | null;
      const { beliefRef, actorId: objectId } = kernelEvent?.payload ?? {};
      if (
        typeof objectId !== "string" ||
        typeof beliefRef !== "string" ||
        !beliefRef.startsWith(LEARNED_BELIEF)
      )
        throw new DecisionCognitionIntegrityError("record");
      const { items, nextPage } = pageOf([readRevision(beliefRef)], page);
      return {
        version: 1,
        status: "available",
        privacyClass: "private_cognition",
        eventId,
        objectId,
        page,
        pageSize: DECISION_COGNITION_PAGE_SIZE,
        nextPage,
        revisions:
          items.length === 0
            ? []
            : await this.revisions(scope, await this.visible(scope, objectId), objectId, items),
      };
    });
  }

  async runPage(
    authorization: RuntimeAuthorizationContext,
    scope: BrowserScope,
    runId: string,
    page: number,
  ): Promise<DecisionCognitionPage> {
    const linked = await this.policyPage(authorization, scope, page, { runId });
    return {
      version: 1,
      status: "available",
      privacyClass: "private_cognition",
      runId,
      page,
      pageSize: DECISION_COGNITION_PAGE_SIZE as typeof DECISION_COGNITION_PAGE_SIZE,
      ...linked,
    };
  }

  private async policyPage(
    authorization: RuntimeAuthorizationContext,
    scope: BrowserScope,
    page: number,
    selector: { evaluationId?: string; runId?: string },
  ) {
    const row = await withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT * FROM clockgrove.decision_policy_evaluation($1,$2,$3,$4,$5,$6)`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          selector.evaluationId ?? null,
          selector.runId ?? null,
        ],
      );
      const found = result.rows[0] as Row | undefined;
      if (found === undefined) throw new DecisionNotFoundError();
      return found;
    });
    if (this.artifacts === undefined) throw new DecisionCognitionIntegrityError("record");
    const artifacts =
      typeof this.artifacts === "function" ? await this.artifacts() : this.artifacts;
    const stored = await artifacts.get(authorization, {
      ...scope,
      partitionId: decodeOpaqueId(text(row, "partition_id"), "PartitionId"),
      artifactId: decodeOpaqueId(text(row, "input_artifact_id"), "ArtifactId"),
    });
    const evaluation = decodeCanonicalNode(
      JSON.parse(new TextDecoder().decode(stored.bytes))[1],
    ) as BoundPolicyEvaluation;
    if (
      evaluation?.schemaVersion !== 1 ||
      typeof evaluation.resultHash !== "string" ||
      evaluation.binding?.artifactHash !== evaluation.artifactHash
    )
      throw new DecisionCognitionIntegrityError("record");
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT source_document_id, source_version, source_hash, adoption_ordinal, belief_citations
         FROM clockgrove.actor_policy_bindings
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND binding_id=$5 AND artifact_hash=$6`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          text(row, "actor_id"),
          evaluation.binding.bindingId,
          evaluation.artifactHash,
        ],
      );
      const binding = result.rows[0] as Row | undefined;
      if (
        binding === undefined ||
        Number(binding.adoption_ordinal) !== evaluation.binding.adoptionOrdinal
      )
        throw new DecisionCognitionIntegrityError("record");
      const citations = binding.belief_citations as { beliefId: string; revision: number }[];
      const { items, nextPage } = pageOf(
        citations.map((c) => ({ ...c, ref: `learned:${c.beliefId}@${c.revision}` })),
        page,
      );
      const objectId = text(row, "actor_id");
      const revisions =
        items.length === 0
          ? []
          : await this.revisions(scope, await this.visible(scope, objectId), objectId, items);
      const policy: DecisionCognitionPolicy = {
        evaluationId: text(row, "evaluation_id"),
        runId: text(row, "run_id"),
        evaluation,
        binding: {
          bindingId: evaluation.binding.bindingId,
          version: evaluation.binding.adoptionOrdinal,
        },
        artifactHash: evaluation.artifactHash,
        skill: {
          documentId: text(binding, "source_document_id"),
          version: Number(binding.source_version),
          sourceHash: text(binding, "source_hash"),
        },
        ...(evaluation.outcome.status === "evaluated"
          ? { action: evaluation.outcome.proposal }
          : {}),
      };
      return { objectId, policy, revisions, nextPage };
    });
  }

  private async visible(scope: BrowserScope, actorId: string): Promise<Visible> {
    const result = await this.client.query(VISIBLE, [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      actorId,
    ]);
    const row = result.rows[0] as Row | undefined;
    const timelineIds = row?.timeline_ids;
    const throughSequences = row?.through_sequences;
    if (!Array.isArray(timelineIds) || !Array.isArray(throughSequences))
      throw new TypeError("PostgreSQL returned a malformed ancestry");
    return { timelineIds: timelineIds.map(String), throughSequences: throughSequences.map(String) };
  }

  private async revisions(
    scope: BrowserScope,
    visible: Visible,
    actorId: string,
    items: ReturnType<typeof pageOf>["items"],
  ): Promise<readonly DecisionCognitionRevision[]> {
    const stored = await this.client.query(
      `WITH ${cutEventsCte("$8")} SELECT revision.event_id, revision.schema_version, revision.payload
         FROM unnest($5::text[], $6::integer[]) AS wanted (belief_id, revision)
        CROSS JOIN unnest($3::text[], $7::bigint[]) AS visible (timeline_id, through_sequence)
         JOIN cut_events AS revision
           ON revision.tenant_id = $1 AND revision.world_id = $2
          AND revision.timeline_id = visible.timeline_id
          AND revision.actor_sequence <= visible.through_sequence
          AND revision.actor_id = $4
          AND (revision.payload->>'beliefId') = wanted.belief_id
          AND ((revision.payload->>'revision')::integer) = wanted.revision
          AND revision.event_type = 'BeliefRevised' AND revision.schema_version = 2`,
      [
        scope.tenantId,
        scope.worldId,
        visible.timelineIds,
        actorId,
        items.map((item) => item.read.beliefId),
        items.map((item) => item.revision),
        visible.throughSequences,
        scope.timelineId,
      ],
    );
    const byKey = new Map<string, Row>();
    for (const row of stored.rows as Row[]) {
      const payload = decodeOrThrow("revision", () => decodeBeliefRevised(payloadOf(row)));
      const key = `${payload.beliefId}@${payload.revision}`;
      // Two visible rows of one revision mean two timelines' histories were mixed.
      if (byKey.has(key)) throw new DecisionCognitionIntegrityError("revision");
      byKey.set(key, row);
    }
    const episodes = await this.episodes(
      visible,
      scope,
      [...byKey.values()].map((row) => String(payloadOf(row).episodeId)),
    );
    let previous: { beliefId: string; previousRevisionId: string | null } | undefined;
    return items.map(({ read, revision }) => {
      const row = byKey.get(`${read.beliefId}@${revision}`);
      if (row === undefined) throw new DecisionCognitionIntegrityError("revision");
      const payload = payloadOf(row);
      const eventId = text(row, "event_id");
      const previousRevisionId = (payload.previousRevisionId as string | null) ?? null;
      // The walk follows `previousRevisionId`: each earlier revision is the one the later cites.
      if (previous?.beliefId === read.beliefId && previous.previousRevisionId !== eventId)
        throw new DecisionCognitionIntegrityError("revision");
      previous = { beliefId: read.beliefId, previousRevisionId };
      const episode = episodes.get(String(payload.episodeId));
      if (episode === undefined) throw new DecisionCognitionIntegrityError("episode");
      return {
        ref: read.ref,
        read: revision === read.revision,
        beliefId: read.beliefId,
        revision,
        eventId,
        schemaVersion: Number(row.schema_version),
        previousRevisionId,
        payload,
        episode,
      };
    });
  }

  /** The episodes by event ID, each with its perceptions and their source world events. */
  private async episodes(
    visible: Visible,
    scope: BrowserScope,
    episodeIds: readonly string[],
  ): Promise<ReadonlyMap<string, DecisionCognitionEpisode>> {
    const stored = await this.cognitive(visible, scope, "EpisodeRecorded", [
      ...new Set(episodeIds),
    ]);
    const decoded = stored.map((row) => ({
      row,
      payload: decodeOrThrow("episode", () => decodeEpisodeRecorded(payloadOf(row))),
    }));
    const perceptions = new Map<string, DecisionCognitionPerception>();
    for (const row of await this.cognitive(visible, scope, "PerceptionRecorded", [
      ...new Set(decoded.flatMap(({ payload }) => payload.perceptionIds)),
    ])) {
      const payload = decodeOrThrow("perception", () => decodePerceptionRecorded(payloadOf(row)));
      perceptions.set(text(row, "event_id"), {
        perceptionId: text(row, "event_id"),
        schemaVersion: Number(row.schema_version),
        simulationTime: text(row, "simulation_time"),
        payload: payloadOf(row),
        source: {
          eventId: payload.sourceEventId,
          eventType: payload.sourceEventType,
          revision: payload.sourceRevision,
        },
      });
    }
    return new Map(
      decoded.map(({ row, payload }) => [
        text(row, "event_id"),
        {
          episodeId: text(row, "event_id"),
          schemaVersion: Number(row.schema_version),
          simulationTime: text(row, "simulation_time"),
          ...(row.inaccessible === true ? { accessibility: "inaccessible" as const } : {}),
          payload: payloadOf(row),
          perceptions: payload.perceptionIds.map((id) => {
            const perception = perceptions.get(id);
            if (perception === undefined) throw new DecisionCognitionIntegrityError("perception");
            return perception;
          }),
        },
      ]),
    );
  }

  /** Rows by event ID on the visible timelines: a revision's episode may be an ancestor's. */
  private async cognitive(
    visible: Visible,
    scope: BrowserScope,
    type: "EpisodeRecorded" | "PerceptionRecorded",
    eventIds: readonly string[],
  ): Promise<readonly Row[]> {
    if (eventIds.length === 0) return [];
    const result = await this.client.query(
      `WITH ${cutEventsCte("$7")} SELECT event.event_id, event.schema_version,
              event.simulation_time::text AS simulation_time, event.payload,
              EXISTS (
                SELECT 1 FROM cut_events AS accessibility
                JOIN unnest($3::text[], $6::bigint[]) AS access_scope (timeline_id, through_sequence)
                  ON accessibility.timeline_id = access_scope.timeline_id
                 AND accessibility.actor_sequence <= access_scope.through_sequence
               WHERE accessibility.tenant_id = event.tenant_id
                 AND accessibility.world_id = event.world_id
                 AND accessibility.actor_id = event.actor_id
                 AND accessibility.event_type = 'EpisodeAccessibilityChanged'
                 AND accessibility.payload->>'episodeId' = event.payload->>'episodeId'
                 AND accessibility.payload->>'accessibility' = 'inaccessible'
              ) AS inaccessible
         FROM cut_events AS event
         JOIN unnest($3::text[], $6::bigint[]) AS visible (timeline_id, through_sequence)
           ON event.timeline_id = visible.timeline_id
          AND event.actor_sequence <= visible.through_sequence
        WHERE event.tenant_id = $1 AND event.event_id = ANY($4::text[]) AND event.world_id = $2
          AND event.event_type = $5 AND event.schema_version = 2`,
      [
        scope.tenantId,
        scope.worldId,
        visible.timelineIds,
        eventIds,
        type,
        visible.throughSequences,
        scope.timelineId,
      ],
    );
    return result.rows as Row[];
  }
}

function decodeOrThrow<T>(
  reason: ConstructorParameters<typeof DecisionCognitionIntegrityError>[0],
  decode: () => T,
): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof ContractDecodeError || error instanceof TypeError)
      throw new DecisionCognitionIntegrityError(reason);
    throw error;
  }
}
