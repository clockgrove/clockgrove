import type {
  ConsolidationCommittedEvent,
  ConsolidationJobRecord,
  ConsolidationJobScope,
  ConsolidationOpen,
  ConsolidationOpened,
  ConsolidationScope,
  ConsolidationStore,
  ConsolidationStoredPayload,
  ConsolidationWakeSelection,
  RuntimeAuthorizationContext,
} from "@clockgrove/application";
import {
  canonicalBytes,
  consolidationJobId,
  JOURNAL_EVENT_REGISTRY,
  mintAuthorityDecisionId,
  TRUSTED_ID_PREFIX,
  verifyCognitiveEvents,
} from "@clockgrove/application";
import {
  type BeliefRevisedPayload,
  CONSOLIDATION_JOB_STATES,
  CONSOLIDATION_MAX_MANIFEST_ITEMS,
  CONSOLIDATION_STEPS,
  type CognitiveEventDraft,
  type ConsolidationClaimCheck,
  type ConsolidationDecision,
  type ConsolidationJobState,
  type ConsolidationManifest,
  type ConsolidationPolicy,
  type ConsolidationProposal,
  type ConsolidationStep,
  type PrincipalId,
  type SummaryProposal,
  type TenantId,
} from "@clockgrove/contracts";
import { PostgreSqlActorDocuments } from "./postgres-actor-documents.js";
import { decodeStoredCognitiveEvent } from "./postgres-cognitive-journal.js";
import { COGNITIVE_OVERLAY_CTE } from "./postgres-cognitive-overlay.js";
import {
  adoptWakeProposal,
  currentWakeSource,
  proposeWake,
  readWakeProposal,
  storedWakeSelection,
  verifyWakeBinding,
  type WakeCapabilityReader,
  type WakeRow,
} from "./postgres-consolidation-wakes.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { authorizedRead, withClientTransaction } from "./postgres-transaction.js";
import { readLine } from "./postgres-undo.js";
import { ensureWorldGraph } from "./postgres-world-graph.js";
import { sha256Hex } from "./r2-bucket.js";

type Row = Readonly<Record<string, unknown>>;

/** The simulated day a job's budget is counted in (issue 551). */
const DAY_MS = 86_400_000;

const RUNNING_STATES: readonly ConsolidationJobState[] = ["requested", "manifested", "decided"];

const JOB_COLUMNS = `tenant_id, world_id, timeline_id, space_id, actor_id, consolidation_id,
  slot::text AS slot, simulation_time::text AS simulation_time, policy_version,
  reserved_microusd::text AS reserved_microusd, state, failed_step, reason, manifest, manifest_hash,
  decisions, proposals, proposals_hash, committed_event_ids, summary, claim_checks, audience_kind, audience_id, rebuild_document_id, rebuild_version`;

const utf8 = new TextEncoder();

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

function optionalText(row: Row, key: string): string | null {
  return row[key] === null ? null : text(row, key);
}

/** A bigint column read as text, as a safe integer. */
function count(row: Row, key: string): number {
  const value = Number(text(row, key));
  if (!Number.isSafeInteger(value)) throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

function optionalCount(row: Row, key: string): number | null {
  return row[key] === null ? null : count(row, key);
}

function member<T extends string>(row: Row, key: string, values: readonly T[]): T {
  const value = text(row, key);
  if (!(values as readonly string[]).includes(value))
    throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value as T;
}

function optionalArray<T>(row: Row, key: string): readonly T[] | null {
  const value = row[key];
  if (value === null) return null;
  if (!Array.isArray(value)) throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value as T[];
}

function decodeJob(row: Row): ConsolidationJobRecord {
  const manifest = row.manifest;
  if (manifest !== null && (typeof manifest !== "object" || Array.isArray(manifest)))
    throw new TypeError("PostgreSQL returned a malformed manifest");
  return {
    tenantId: text(row, "tenant_id"),
    worldId: text(row, "world_id"),
    timelineId: text(row, "timeline_id"),
    spaceId: text(row, "space_id"),
    ...(row.actor_id === null
      ? {
          actorId: null,
          audience: {
            kind: member(row, "audience_kind", ["family", "space", "world"] as const),
            id: text(row, "audience_id"),
          },
        }
      : { actorId: text(row, "actor_id") }),
    consolidationId: text(row, "consolidation_id"),
    slot: count(row, "slot"),
    simulationTime: count(row, "simulation_time"),
    policyVersion: text(row, "policy_version"),
    reservedMicrousd: count(row, "reserved_microusd"),
    state: member(row, "state", CONSOLIDATION_JOB_STATES),
    failedStep: row.failed_step === null ? null : member(row, "failed_step", CONSOLIDATION_STEPS),
    reason: optionalText(row, "reason"),
    manifest: manifest as ConsolidationManifest | null,
    manifestHash: optionalText(row, "manifest_hash"),
    decisions: optionalArray<ConsolidationDecision>(row, "decisions"),
    proposals: optionalArray<ConsolidationProposal>(row, "proposals"),
    proposalsHash: optionalText(row, "proposals_hash"),
    ...(row.rebuild_document_id == null
      ? {}
      : {
          rebuild: {
            documentId: text(row, "rebuild_document_id"),
            version: Number(row.rebuild_version),
          },
        }),
    summary: row.summary as SummaryProposal | null,
    claimChecks: (row.claim_checks ?? null) as readonly ConsolidationClaimCheck[] | null,
    committedEventIds: optionalArray<string>(row, "committed_event_ids"),
  };
}

function decodePayload(row: Row): ConsolidationStoredPayload {
  const payload = row.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload))
    throw new TypeError("PostgreSQL returned a malformed payload");
  return {
    eventId: text(row, "event_id"),
    payloadHash: text(row, "payload_hash"),
    simulationTime: count(row, "simulation_time"),
    payload: payload as Readonly<Record<string, unknown>>,
  };
}

/** The world's system principal, with the private_cognition ceiling a consolidation job runs under. */
function systemAuthorization(tenantId: string, worldId: string): RuntimeAuthorizationContext {
  return {
    tenantId: tenantId as TenantId,
    principalId: `system:world:${worldId}` as PrincipalId,
    privacyCeiling: { version: 1, allowedCategories: ["private_cognition", "public_scene"] },
  };
}

/**
 * ConsolidationStore over `clockgrove.consolidation_jobs` (issue 551). Every method is one
 * transaction as the job's world's system principal under a private_cognition ceiling; the table's
 * policies admit no other writer and its trigger only forward moves with the frozen inputs fixed.
 * A commit writes its receipt, allowing decision, cognitive events, current-belief rows and job row
 * together, so a job's outputs are all committed or none are.
 */
export class PostgreSqlConsolidationStore implements ConsolidationStore {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly wakeCapabilities?: WakeCapabilityReader,
  ) {}

  /** Without shared model jobs, no job can open or recover without an existing
   * job, a present actor's episode, or at least one wake choice. */
  async hasCadenceSource(
    scope: Omit<ConsolidationScope, "actorId">,
    present: readonly string[],
    through: number,
  ) {
    const result = await authorizedRead(
      this.client,
      systemAuthorization(scope.tenantId, scope.worldId),
      `SELECT 1 WHERE EXISTS (SELECT FROM clockgrove.consolidation_jobs
        WHERE tenant_id=caller.tenant AND world_id=$1 AND timeline_id=$2)
      OR EXISTS (SELECT FROM unnest($3::text[]) a(actor_id)
        WHERE caller.tenant IS NOT NULL AND (
          EXISTS (SELECT FROM clockgrove.cognitive_events e
           WHERE e.tenant_id=caller.tenant AND e.world_id=$1 AND e.timeline_id=$2
             AND e.actor_id=a.actor_id AND e.event_type='EpisodeRecorded' AND e.simulation_time<=$4)
          OR EXISTS (SELECT FROM clockgrove.consolidation_wake_window($1,$2,a.actor_id,$4,1))))`,
      [scope.worldId, scope.timelineId, present, through],
    );
    return result.rows.length > 0;
  }

  /** Opens a bounded page of invalid heads; existing jobs own retry, reservation and recovery. */
  async rebuildSummaries(
    scope: Omit<ConsolidationScope, "actorId">,
    input: {
      readonly slot: number;
      readonly simulationTime: number;
      readonly policyVersion: string;
      readonly reserveMicrousd: number;
      readonly dailyBudgetMicrousd: number;
    },
    limit: number,
  ): Promise<readonly ConsolidationJobRecord[]> {
    const candidates = await this.transaction(scope.tenantId, scope.worldId, async () => {
      const found = await this.client.query(
        `SELECT document.document_id,document.current_version,${JOB_COLUMNS.split(",")
          .map((column) => `job.${column.trim()}`)
          .join(",")}
         FROM clockgrove.actor_documents document
         JOIN clockgrove.actor_document_versions head ON head.tenant_id=document.tenant_id AND head.document_id=document.document_id AND head.version=document.current_version
         JOIN clockgrove.consolidation_jobs job ON job.tenant_id=head.tenant_id AND job.consolidation_id=head.summary_evidence->>'consolidationId'
         WHERE document.tenant_id=$1 AND document.world_id=$2 AND document.timeline_id=$3 AND document.kind='summary' AND document.state='active'
           AND (job.actor_id IS NULL OR clockgrove.runtime_actor_memory_reader($1,$2,$3,job.actor_id))
           AND clockgrove.summary_reconstruction_state(document.tenant_id,document.document_id,document.current_version)<>'available'
           AND NOT EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs running
             WHERE running.tenant_id=job.tenant_id AND running.world_id=job.world_id AND running.timeline_id=job.timeline_id
               AND running.actor_id IS NOT DISTINCT FROM job.actor_id
               AND running.audience_kind IS NOT DISTINCT FROM job.audience_kind AND running.audience_id IS NOT DISTINCT FROM job.audience_id
               AND running.state IN ('requested','manifested','decided'))
           AND NOT EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs recovery WHERE recovery.tenant_id=document.tenant_id AND recovery.rebuild_document_id=document.document_id AND recovery.rebuild_version=document.current_version AND (recovery.state<>'skipped' OR recovery.simulation_time / 86400000 = $5::bigint))
         ORDER BY document.document_id LIMIT $4`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          limit,
          Math.floor(input.simulationTime / DAY_MS),
        ],
      );
      return found.rows as Row[];
    });
    const jobs = await this.transaction(scope.tenantId, scope.worldId, async () => {
      const running = await this.client.query(
        `WITH claims AS (SELECT consolidation_id FROM clockgrove.consolidation_jobs
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
          AND (actor_id IS NULL OR clockgrove.runtime_actor_memory_reader($1,$2,$3,actor_id))
          AND (rebuild_document_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM clockgrove.actor_documents document
            JOIN clockgrove.actor_document_versions head ON head.tenant_id=document.tenant_id AND head.document_id=document.document_id AND head.version=document.current_version
            JOIN clockgrove.consolidation_jobs original ON original.tenant_id=head.tenant_id AND original.consolidation_id=head.summary_evidence->>'consolidationId'
            WHERE document.tenant_id=$1 AND document.world_id=$2 AND document.timeline_id=$3 AND document.kind='summary' AND document.state='active'
              AND original.actor_id IS NOT DISTINCT FROM consolidation_jobs.actor_id
              AND original.audience_kind IS NOT DISTINCT FROM consolidation_jobs.audience_kind
              AND original.audience_id IS NOT DISTINCT FROM consolidation_jobs.audience_id
              AND clockgrove.summary_reconstruction_state(document.tenant_id,document.document_id,document.current_version)<>'available'))
          AND state IN ('requested','manifested','decided') AND updated_at<=statement_timestamp()-interval '15 minutes'
        ORDER BY updated_at,consolidation_id LIMIT $4 FOR UPDATE SKIP LOCKED)
        UPDATE clockgrove.consolidation_jobs job SET updated_at=statement_timestamp()
        FROM claims WHERE job.tenant_id=$1 AND job.consolidation_id=claims.consolidation_id
        RETURNING ${JOB_COLUMNS.split(",")
          .map((column) => `job.${column.trim()}`)
          .join(",")}`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          Math.max(0, limit - Math.min(candidates.length, Math.ceil(limit / 2))),
        ],
      );
      return (running.rows as Row[]).map(decodeJob);
    });
    const openings: ConsolidationOpen[] = [];
    for (const row of candidates.slice(0, limit - jobs.length)) {
      const original = decodeJob(row);
      if (original.manifest === null) continue;
      const rebuild = {
        documentId: text(row, "document_id"),
        version: Number(row.current_version),
      };
      const consolidationId = `consolidation:${await sha256Hex(canonicalBytes(["summary-rebuild", scope.worldId, scope.timelineId, rebuild.documentId, rebuild.version, Math.floor(input.simulationTime / DAY_MS)]))}`;
      openings.push({ ...input, scope: original, consolidationId, rebuild });
    }
    for (const opened of await this.openPage(openings)) {
      if (opened.status !== "opened") continue;
      jobs.push(opened.job);
    }
    return jobs;
  }

  async wakeSelection(
    scope: ConsolidationScope,
    consolidationId: string,
    simulationTime: number,
    policy: ConsolidationPolicy,
  ) {
    const candidate = await this.transaction(scope.tenantId, scope.worldId, async () => {
      const observed = await readWakeProposal(
        this.client,
        scope,
        consolidationId,
        simulationTime,
        policy.distillationMinimumChoices,
        policy.distillationWindow,
      );
      if (!observed || (await this.wakeWindowConsumed(scope, consolidationId, observed.selection)))
        return;
      return (await currentWakeSource(this.client, scope, observed.declaration.source, false))
        ? observed
        : undefined;
    });
    if (!candidate) return undefined;
    return this.authorizedWake(scope, candidate);
  }

  private async authorizedWake(
    scope: ConsolidationScope,
    candidate: NonNullable<Awaited<ReturnType<typeof proposeWake>>>,
  ) {
    // Membership, session scope and current grants use the participant's own transactions.
    const capabilities = await this.wakeCapabilities?.(scope, candidate.participant);
    return capabilities &&
      candidate.declaration.requiredCapabilities.every((name) => capabilities.includes(name))
      ? candidate.selection
      : undefined;
  }

  private async wakeWindowConsumed(
    scope: ConsolidationJobScope,
    consolidationId: string,
    selection: ConsolidationWakeSelection,
  ) {
    const previous = await this.client.query(
      `SELECT 1 FROM clockgrove.consolidation_wake_inputs f JOIN clockgrove.consolidation_jobs j USING (tenant_id,consolidation_id)
        WHERE (f.tenant_id,f.world_id,f.timeline_id,f.actor_id) = ($1,$2,$3,$4)
          AND f.event_ids[1]=$5 AND f.consolidation_id<>$6 AND j.state='committed' LIMIT 1`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.actorId,
        selection.eventIds[0],
        consolidationId,
      ],
    );
    return previous.rows.length > 0;
  }

  async openDue(
    scope: Omit<ConsolidationScope, "actorId">,
    actorIds: readonly string[],
    slot: number,
    simulationTime: number,
    limit: number,
    policy: ConsolidationPolicy,
    signal: AbortSignal,
  ) {
    const candidates = await this.candidates(
      scope,
      actorIds,
      slot,
      simulationTime,
      limit,
      policy,
      signal,
    );
    signal.throwIfAborted();
    const jobs: { job: ConsolidationJobRecord; recover: boolean }[] = [];
    const openings: ConsolidationOpen[] = [];
    for (const { actorId, running, consolidationId, wakeSelection, wakeOnly } of candidates) {
      if (running) jobs.push({ job: running, recover: true });
      else
        openings.push({
          scope: { ...scope, actorId },
          slot,
          simulationTime,
          consolidationId,
          policyVersion: policy.policyVersion,
          reserveMicrousd: policy.jobCeilingMicrousd,
          dailyBudgetMicrousd: policy.dailyBudgetMicrousd,
          ...(wakeSelection ? { wakeSelection, wakeOnly } : {}),
        });
    }
    for (const opened of await this.openPage(openings))
      if (opened.status === "opened") jobs.push({ job: opened.job, recover: false });
    return jobs;
  }

  private async candidates(
    scope: Omit<ConsolidationScope, "actorId">,
    actorIds: readonly string[],
    slot: number,
    simulationTime: number,
    limit: number,
    policy: ConsolidationPolicy,
    signal: AbortSignal,
  ) {
    const due = [];
    const line = await this.transaction(scope.tenantId, scope.worldId, () =>
      readLine(this.client, scope),
    );
    // A disagreement or an already consumed window must not occupy another actor's page slot.
    for (let offset = 0; offset < actorIds.length && due.length < limit; offset += limit) {
      signal.throwIfAborted();
      const result = await this.transaction(scope.tenantId, scope.worldId, () =>
        this.client.query(
          `WITH ${COGNITIVE_OVERLAY_CTE}, candidates AS (
          SELECT actor.actor_id AS candidate, running.*,episode.present
           FROM unnest($4::text[]) AS actor(actor_id)
           LEFT JOIN LATERAL (
             SELECT ${JOB_COLUMNS}, job.updated_at
               FROM clockgrove.consolidation_jobs job
              WHERE (job.tenant_id, job.world_id, job.timeline_id, job.actor_id) =
                    ($1, $2, $3, actor.actor_id)
                AND job.state IN ('requested', 'manifested', 'decided')
           ) running ON true
           LEFT JOIN LATERAL (SELECT true AS present FROM clockgrove.cognitive_events e
            WHERE (e.tenant_id,e.world_id,e.timeline_id,e.actor_id)=($1,$2,$3,actor.actor_id)
              AND e.event_type='EpisodeRecorded' AND e.simulation_time<=$6 LIMIT 1) episode ON true
          WHERE clockgrove.runtime_actor_memory_reader($1,$2,$3,actor.actor_id) AND (running.updated_at <= statement_timestamp() - interval '15 minutes'
             OR (running.consolidation_id IS NULL AND NOT EXISTS (
                   SELECT 1 FROM clockgrove.consolidation_jobs job
                    WHERE (job.tenant_id, job.world_id, job.timeline_id, job.actor_id, job.slot) =
                          ($1, $2, $3, actor.actor_id, $5::bigint)
                      AND job.rebuild_document_id IS NULL
                 ) AND (episode.present OR EXISTS (
                   SELECT 1 FROM clockgrove.consolidation_wake_window($2,$3,actor.actor_id,$6,$8)
                   HAVING count(declared_routine)=$8
                 ))))
          ORDER BY running.updated_at NULLS LAST, actor.actor_id LIMIT $7 OFFSET $9)
          SELECT c.*, CASE WHEN NOT EXISTS (
            SELECT 1 FROM clockgrove.consolidation_wake_inputs f JOIN clockgrove.consolidation_jobs j USING(tenant_id,consolidation_id)
            WHERE (f.tenant_id,f.world_id,f.timeline_id,f.actor_id)=($1,$2,$3,c.candidate)
              AND f.event_ids[1]=w.votes->0->>'event_id' AND j.state='committed')
          AND EXISTS(SELECT FROM clockgrove.actor_documents d JOIN clockgrove.actor_document_versions v
            ON (v.tenant_id,v.document_id,v.version)=(d.tenant_id,d.document_id,d.current_version)
            WHERE (d.tenant_id,d.world_id,d.timeline_id,d.actor_id)=($1,$2,$3,c.candidate)
              AND d.document_id=source->>'documentId' AND d.path=source->>'path' AND d.current_version::text=source->>'version'
              AND v.source_hash=source->>'sourceHash' AND d.kind='skill' AND d.state='active')
          THEN w.votes END AS votes, EXISTS(SELECT FROM cognitive_overlay WHERE actor_id=c.candidate AND event_type='EpisodeRecorded') AS episode
          FROM candidates c
          LEFT JOIN LATERAL (
            SELECT jsonb_agg(v ORDER BY v.ordinality) AS votes
            FROM clockgrove.consolidation_wake_window($2,$3,c.candidate,$6,$10) WITH ORDINALITY v
          ) w ON c.consolidation_id IS NULL
          JOIN LATERAL (SELECT w.votes->0->'declared_routine'->'source' AS source) head ON true
          WHERE c.present OR c.consolidation_id IS NOT NULL OR w.votes IS NOT NULL
          ORDER BY c.updated_at NULLS LAST,c.candidate`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            actorIds,
            slot,
            simulationTime,
            limit,
            policy.distillationMinimumChoices,
            offset,
            CONSOLIDATION_MAX_MANIFEST_ITEMS + 1,
          ],
        ),
      );
      // A scheduled page has a dedicated connection per participant grant.
      const candidate = async (row: Row) => {
        signal.throwIfAborted();
        const actorId = text(row, "candidate");
        const running = row.consolidation_id === null ? undefined : decodeJob(row);
        const consolidationId = consolidationJobId(scope.worldId, line, actorId, slot);
        const actorScope = { ...scope, actorId };
        const proposal = row.votes
          ? await proposeWake(
              row.votes as WakeRow[],
              actorScope,
              consolidationId,
              policy.distillationMinimumChoices,
              policy.distillationWindow,
            )
          : undefined;
        const wakeSelection = proposal
          ? await this.authorizedWake(actorScope, proposal)
          : undefined;
        return running || row.episode || wakeSelection
          ? { actorId, running, consolidationId, wakeSelection, wakeOnly: !row.episode }
          : undefined;
      };
      const rows = result.rows as Row[];
      const page = await Promise.all(rows.map(candidate));
      for (const entry of page) if (entry && due.length < limit) due.push(entry);
      if (result.rows.length < limit) break;
    }
    return due;
  }

  /** Page families that can open or recover, least recently served first. */
  async dueFamilies(
    scope: Omit<ConsolidationScope, "actorId">,
    actorIds: readonly string[],
    slot: number,
  ): Promise<readonly string[]> {
    return this.transaction(scope.tenantId, scope.worldId, async () => {
      await ensureWorldGraph(this.client, scope);
      const result = await this.client.query(
        `WITH evidenced AS MATERIALIZED (
           SELECT DISTINCT family.id FROM clockgrove.graph_edges edge
           JOIN clockgrove.events source ON (source.tenant_id,source.world_id,source.timeline_id,source.event_id) =
             (edge.tenant_id,edge.world_id,edge.timeline_id,edge.source_event_id)
           CROSS JOIN LATERAL (VALUES (edge.from_node),(CASE WHEN edge.edge_type='parent-of' THEN edge.to_node END)) family(id)
           WHERE edge.tenant_id=$1 AND edge.world_id=$2 AND edge.timeline_id=$3
             AND edge.valid_to IS NULL AND edge.access_class='public_scene' AND source.privacy_class='public_scene'
             AND source.simulation_time<=$6::bigint
             AND edge.edge_type IN ('parent-of','member-of') AND family.id=ANY($4::text[])
             AND (edge.from_node=ANY($4::text[]) OR edge.edge_type='parent-of' AND edge.to_node=ANY($4::text[]))
             AND clockgrove.consolidation_source_available($1,$2,$3,source.event_id,source.payload_hash)
         )
         SELECT actor.id FROM unnest($4::text[]) actor(id)
         LEFT JOIN evidenced ON evidenced.id=actor.id
         LEFT JOIN clockgrove.consolidation_jobs running ON running.tenant_id=$1 AND running.world_id=$2
           AND running.timeline_id=$3 AND running.actor_id IS NULL AND running.audience_kind='family'
           AND running.audience_id=actor.id AND running.state IN ('requested','manifested','decided')
         LEFT JOIN LATERAL (SELECT job.updated_at FROM clockgrove.consolidation_jobs job
           WHERE job.tenant_id=$1 AND job.world_id=$2 AND job.timeline_id=$3 AND job.actor_id IS NULL
             AND job.audience_kind='family' AND job.audience_id=actor.id AND job.rebuild_document_id IS NULL
           ORDER BY job.slot DESC LIMIT 1) latest ON true
         WHERE (running.updated_at<=statement_timestamp()-interval '15 minutes'
           OR running.consolidation_id IS NULL AND evidenced.id IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM clockgrove.consolidation_jobs job
             WHERE job.tenant_id=$1 AND job.world_id=$2 AND job.timeline_id=$3 AND job.actor_id IS NULL
               AND job.audience_kind='family' AND job.audience_id=actor.id AND job.slot=$5
               AND job.rebuild_document_id IS NULL AND job.state NOT IN ('requested','manifested','decided'))
         ORDER BY COALESCE(running.updated_at,latest.updated_at) NULLS FIRST,actor.id LIMIT 16`,
        [scope.tenantId, scope.worldId, scope.timelineId, actorIds, slot, Number.MAX_SAFE_INTEGER],
      );
      return result.rows.map((row) => text(row as Row, "id"));
    });
  }

  /** Same bounded recovery age and slot satisfaction for each public audience. */
  async dueShared(scope: ConsolidationJobScope, slot: number): Promise<boolean | string> {
    if (scope.actorId !== null || scope.audience === undefined)
      throw new TypeError("shared scope required");
    const audience = scope.audience;
    return this.transaction(scope.tenantId, scope.worldId, async () => {
      const result = await this.client.query(
        `SELECT consolidation_id,state,rebuild_document_id,updated_at<=statement_timestamp()-interval '15 minutes' AS recover
          FROM clockgrove.consolidation_jobs WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id IS NULL
            AND audience_kind=$4 AND audience_id=$5 AND (slot=$6 AND rebuild_document_id IS NULL OR state IN ('requested','manifested','decided'))
          ORDER BY state IN ('requested','manifested','decided') DESC LIMIT 1`,
        [scope.tenantId, scope.worldId, scope.timelineId, audience.kind, audience.id, slot],
      );
      const row = result.rows[0] as Row | undefined;
      if (row === undefined) return true;
      if (!RUNNING_STATES.includes(row.state as ConsolidationJobState) || row.recover !== true)
        return false;
      const id = text(row, "consolidation_id");
      if (audience.kind !== "family" || row.rebuild_document_id !== null) return id;
      const claimed = await this.client.query(
        `WITH claim AS (SELECT consolidation_id FROM clockgrove.consolidation_jobs
           WHERE tenant_id=$1 AND consolidation_id=$2 AND state IN ('requested','manifested','decided')
             AND updated_at<=statement_timestamp()-interval '15 minutes' FOR UPDATE SKIP LOCKED)
         UPDATE clockgrove.consolidation_jobs job SET updated_at=statement_timestamp()
           FROM claim WHERE job.tenant_id=$1 AND job.consolidation_id=claim.consolidation_id RETURNING job.consolidation_id`,
        [scope.tenantId, id],
      );
      return claimed.rows.length === 1 ? id : false;
    });
  }

  async open(input: ConsolidationOpen): Promise<ConsolidationOpened> {
    return (await this.openPage([input]))[0]!;
  }

  private async openPage(inputs: readonly ConsolidationOpen[]): Promise<ConsolidationOpened[]> {
    if (!inputs.length) return [];
    const {
      scope: { tenantId, worldId, timelineId },
      simulationTime,
      slot,
      policyVersion,
      reserveMicrousd,
      dailyBudgetMicrousd,
    } = inputs[0]!;
    const address = [tenantId, worldId, timelineId];
    const day = Math.floor(simulationTime / DAY_MS);
    const page = inputs.map(({ scope, consolidationId, rebuild, wakeSelection }, index) => ({
      position: index,
      actor: scope.actorId,
      kind: scope.audience?.kind,
      audience: scope.audience?.id,
      id: consolidationId,
      document: rebuild?.documentId,
      first_event: wakeSelection?.eventIds[0],
      key: `consolidation:${tenantId}:${worldId}:${timelineId}:${scope.actorId ?? JSON.stringify(scope.audience)}`,
    }));
    return this.transaction(tenantId, worldId, async () => {
      await this.client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(key,0))
        FROM unnest($1::text[]) keys(key) ORDER BY key`,
        [page.map((row) => row.key)],
      );
      // Lock the union in partition order. Recheck ownership and death in a fresh snapshot.
      const locks = await this.client.query(
        `WITH owners AS MATERIALIZED (
          SELECT actor, clockgrove.partitions_holding($1,$2,$3,actor) AS partition_id
          FROM unnest($4::text[]) actors(actor) WHERE actor IS NOT NULL)
        SELECT actor,count(*) AS held FROM clockgrove.lock_partition_states($1,$2,$3,
          ARRAY(SELECT DISTINCT partition_id FROM owners)) AS locked(partition_id)
          JOIN owners USING(partition_id) GROUP BY actor`,
        [...address, page.map((row) => row.actor)],
      );
      const held = new Map(
        (locks.rows as Row[]).map((row) => [text(row, "actor"), count(row, "held")]),
      );
      await this.lock(`consolidation-budget:${tenantId}:${worldId}:${timelineId}:${day}`);
      const checks = await this.client.query(
        `
        SELECT p.position,
          (p.actor IS NULL OR clockgrove.runtime_actor_memory_reader($1,$2,$3,p.actor)) AS alive,
          CASE WHEN p.actor IS NOT NULL THEN (SELECT count(*) FROM clockgrove.partitions_holding($1,$2,$3,p.actor)) ELSE 0 END AS present,
          (SELECT coalesce(sum(reserved_microusd),0)::text FROM clockgrove.consolidation_jobs
           WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND simulation_time / ${DAY_MS}=$6::bigint AND state<>'skipped') AS spent,
          EXISTS(SELECT 1 FROM clockgrove.consolidation_wake_inputs f JOIN clockgrove.consolidation_jobs j USING(tenant_id,consolidation_id)
            WHERE (f.tenant_id,f.world_id,f.timeline_id,f.actor_id)=($1,$2,$3,p.actor)
            AND f.event_ids[1]=p.first_event AND f.consolidation_id<>p.id AND j.state='committed') AS consumed,
          found.*
        FROM jsonb_to_recordset($4) p(position integer,actor text,kind text,audience text,id text,document text,first_event text)
        LEFT JOIN LATERAL (
          SELECT ${JOB_COLUMNS}, (consolidation_id=p.id OR (slot=$5::bigint AND rebuild_document_id IS NULL AND p.document IS NULL)) AS existing
          FROM clockgrove.consolidation_jobs
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id IS NOT DISTINCT FROM p.actor
            AND audience_kind IS NOT DISTINCT FROM p.kind AND audience_id IS NOT DISTINCT FROM p.audience
            AND (consolidation_id=p.id OR (slot=$5::bigint AND rebuild_document_id IS NULL AND p.document IS NULL)
              OR state IN ('requested','manifested','decided'))
          ORDER BY existing DESC, consolidation_id<>p.id LIMIT 1
        ) found ON true ORDER BY p.position`,
        [...address, JSON.stringify(page), slot, day],
      );
      let spent = count(checks.rows[0] as Row, "spent");
      const pending = [];
      const results: ConsolidationOpened[] = [];
      const running = new Map<string, string>();
      for (const row of checks.rows as Row[]) {
        const index = Number(row.position);
        const entry = page[index]!;
        const input = inputs[index]!;
        const busy = running.get(entry.key) ?? optionalText(row, "consolidation_id");
        if (!row.alive || count(row, "present") < (held.get(entry.actor ?? "") ?? 0))
          results[index] = { status: "not-due" };
        else if (row.existing) results[index] = { status: "existing", job: decodeJob(row) };
        else if (busy) results[index] = { status: "busy", runningId: busy };
        else if (row.consumed && input.wakeOnly) results[index] = { status: "not-due" };
        else {
          const skipped = spent + reserveMicrousd > dailyBudgetMicrousd;
          if (!skipped) {
            spent += reserveMicrousd;
            running.set(entry.key, entry.id);
          }
          pending.push({
            ...entry,
            space: input.scope.spaceId,
            version: input.rebuild?.version,
            skipped,
            wake: skipped || row.consumed ? undefined : input.wakeSelection,
          });
        }
      }
      if (!pending.length) return results;
      const inserted = await this.client.query(
        `WITH page AS (
          SELECT * FROM jsonb_to_recordset($4) p(actor text,kind text,audience text,id text,document text,
            space text,version integer,skipped boolean)
        )
          INSERT INTO clockgrove.consolidation_jobs (tenant_id,world_id,timeline_id,space_id,actor_id,consolidation_id,
            slot,simulation_time,policy_version,state,reason,reserved_microusd,principal_id,audience_kind,audience_id,rebuild_document_id,rebuild_version)
          SELECT $1,$2,$3,space,actor,id,$5,$6,$7,CASE WHEN skipped THEN 'skipped' ELSE 'requested' END,
            CASE WHEN skipped THEN 'daily-budget-exhausted' END,CASE WHEN skipped THEN 0 ELSE $8::bigint END,
            $9,kind,audience,document,version FROM page RETURNING ${JOB_COLUMNS}
        `,
        [
          ...address,
          JSON.stringify(pending),
          slot,
          simulationTime,
          policyVersion,
          reserveMicrousd,
          `system:world:${worldId}`,
        ],
      );
      const frozen = pending.filter((entry) => entry.wake);
      if (frozen.length)
        await this.client.query(
          `
          INSERT INTO clockgrove.consolidation_wake_inputs(tenant_id,world_id,timeline_id,actor_id,consolidation_id,
             selection_hash,event_ids,has_older_choices,minimum_choices,window_size)
          SELECT $1,$2,$3,actor,id,wake->>'hash',ARRAY(SELECT jsonb_array_elements_text(wake->'eventIds')),
            (wake->>'hasOlderChoices')::boolean,(wake->>'minimumChoices')::integer,(wake->>'windowSize')::integer
          FROM jsonb_to_recordset($4) p(actor text,id text,wake jsonb)`,
          [...address, JSON.stringify(frozen)],
        );
      const jobs = new Map(
        (inserted.rows as Row[]).map((row) => [text(row, "consolidation_id"), decodeJob(row)]),
      );
      for (const entry of pending)
        results[entry.position] = {
          status: entry.skipped ? "skipped" : "opened",
          job: jobs.get(entry.id)!,
        };
      return results;
    });
  }

  async read(
    scope: ConsolidationJobScope,
    consolidationId: string,
  ): Promise<ConsolidationJobRecord | undefined> {
    return this.transaction(scope.tenantId, scope.worldId, async () => {
      await this.lockPhysicalActor(scope);
      const result = await this.client.query(
        `SELECT ${JOB_COLUMNS} FROM clockgrove.consolidation_jobs
          WHERE tenant_id = $1 AND consolidation_id = $2 AND world_id = $3 AND timeline_id = $4
            AND actor_id IS NOT DISTINCT FROM $5::text
            AND audience_kind IS NOT DISTINCT FROM $6::text AND audience_id IS NOT DISTINCT FROM $7::text FOR UPDATE`,
        [
          scope.tenantId,
          consolidationId,
          scope.worldId,
          scope.timelineId,
          scope.actorId,
          "audience" in scope ? (scope.audience?.kind ?? null) : null,
          "audience" in scope ? (scope.audience?.id ?? null) : null,
        ],
      );
      const row = result.rows[0] as Row | undefined;
      if (
        row !== undefined &&
        RUNNING_STATES.includes(row.state as ConsolidationJobState) &&
        (await this.actorDead(scope))
      )
        return decodeJob((await this.endDeadJob(scope.tenantId, consolidationId))!);
      return row === undefined ? undefined : decodeJob(row);
    });
  }

  /** Verifies the historical frozen observations and adopted source without consulting live grants or bindings. */
  async verifiedWakeSelectionHash(job: ConsolidationJobRecord): Promise<string | undefined> {
    if (job.actorId === null || job.state !== "committed" || !job.manifest?.wakeSelectionHash)
      return undefined;
    const expected = job.manifest.wakeSelectionHash;
    return this.transaction(job.tenantId, job.worldId, async () => {
      const frozen = await storedWakeSelection(this.client, job.tenantId, job.consolidationId);
      if (!frozen || frozen.hash !== expected) return undefined;
      const candidate = await readWakeProposal(
        this.client,
        job,
        job.consolidationId,
        job.simulationTime,
        frozen.minimumChoices,
        frozen.windowSize,
        frozen,
      );
      return candidate &&
        (await verifyWakeBinding(
          this.client,
          job,
          job.consolidationId,
          job.simulationTime,
          candidate,
        ))
        ? candidate.selection.hash
        : undefined;
    });
  }

  async committedEvents(
    job: ConsolidationJobRecord,
  ): Promise<readonly ConsolidationCommittedEvent[]> {
    if (job.actorId === null) return [];
    return this.transaction(job.tenantId, job.worldId, async () => {
      const result = await this.client.query(
        `SELECT event_id, actor_id, actor_sequence::text, event_type, schema_version,
                simulation_time::text, privacy_class, payload, payload_hash
           FROM clockgrove.cognitive_events AS evidence
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4
            AND command_id=(SELECT job.command_id FROM clockgrove.consolidation_jobs AS job
              WHERE job.tenant_id=$1 AND job.consolidation_id=$5)
          ORDER BY evidence.actor_sequence LIMIT $6`,
        [
          job.tenantId,
          job.worldId,
          job.timelineId,
          job.actorId,
          job.consolidationId,
          (job.committedEventIds?.length ?? 0) + 2,
        ],
      );
      // One terminal record and one extra row let replay detect an unexpected append.
      return (result.rows as Row[]).map(decodeStoredCognitiveEvent);
    });
  }

  async manifestSources(
    scope: ConsolidationJobScope | ConsolidationJobRecord,
    limit: number,
    simulationTime: number,
  ) {
    if ("rebuild" in scope && scope.rebuild !== undefined) {
      const rebuild = scope.rebuild;
      const original = await this.transaction(scope.tenantId, scope.worldId, async () => {
        const found = await this.client.query(
          `SELECT ${JOB_COLUMNS} FROM clockgrove.consolidation_jobs job
          WHERE job.tenant_id=$1 AND job.consolidation_id=(SELECT summary_evidence->>'consolidationId' FROM clockgrove.actor_document_versions WHERE tenant_id=$1 AND document_id=$2 AND version=$3)`,
          [scope.tenantId, rebuild.documentId, rebuild.version],
        );
        return decodeJob(found.rows[0] as Row);
      });
      const frozen = original.manifest!;
      const stored = await this.privatePayloads(
        original,
        [
          ...frozen.items.map((item) => item.eventId),
          ...(frozen.publicSources?.map((item) => item.eventId) ?? []),
        ],
        false,
      );
      return {
        items: frozen.items.flatMap((item) => {
          const source = stored.get(item.eventId);
          return source?.payloadHash === item.payloadHash ? [{ ...source, kind: item.kind }] : [];
        }),
        maintenance: [],
        ...(frozen.publicSources === undefined
          ? {}
          : {
              publicSources: frozen.publicSources.flatMap((item) => {
                const source = stored.get(item.eventId);
                if (source?.payloadHash !== item.payloadHash) return [];
                const actualFacts = canonicalBytes(source.familyFacts ?? []);
                const frozenFacts = canonicalBytes(item.familyFacts ?? []);
                return actualFacts.length === frozenFacts.length &&
                  actualFacts.every((byte, index) => byte === frozenFacts[index])
                  ? [source]
                  : [];
              }),
            }),
      };
    }
    if (scope.actorId === null) {
      const publicSources = await this.publicPayloads(scope, undefined, limit, simulationTime);
      return { items: [], maintenance: [], publicSources: [...publicSources.values()] };
    }
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new RangeError("limit must be a non-negative integer");
    return this.transaction(scope.tenantId, scope.worldId, async () => {
      // The extra history row signals overflow before the caller freezes either view.
      const result = await this.client.query(
        `WITH ${COGNITIVE_OVERLAY_CTE}, history AS MATERIALIZED (
           SELECT read_sequence AS actor_sequence, event_id, event_type, payload_hash, simulation_time, payload
             FROM cognitive_overlay
            WHERE actor_id=$4 AND clockgrove.runtime_actor_memory_reader($1,$2,$3,$4)
              AND simulation_time <= $6::bigint
              AND event_type IN ('BeliefRevised','EpisodeRecorded','EpisodeAccessibilityChanged')
              AND clockgrove.consolidation_source_available($1,$2,$3,event_id,payload_hash)
            ORDER BY read_sequence LIMIT $5
         ), belief_heads AS (
           SELECT DISTINCT ON (payload->>'beliefId') event_id FROM history
            WHERE event_type='BeliefRevised'
            ORDER BY payload->>'beliefId', (payload->>'revision')::integer DESC, actor_sequence DESC
         ), inaccessible AS (
           SELECT DISTINCT payload->>'episodeId' AS episode_id FROM history
            WHERE event_type='EpisodeAccessibilityChanged'
         )
         SELECT h.event_id, h.payload_hash, h.simulation_time::text AS simulation_time, h.payload,
                CASE WHEN b.event_id IS NOT NULL THEN 'belief'
                     WHEN h.event_type='EpisodeRecorded' AND i.episode_id IS NULL THEN 'episode'
                END AS kind
           FROM history h
           LEFT JOIN belief_heads b ON b.event_id=h.event_id
           LEFT JOIN inaccessible i ON i.episode_id=h.payload->>'episodeId'
          ORDER BY h.actor_sequence`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.actorId, limit + 1, simulationTime],
      );
      const maintenance: ConsolidationStoredPayload[] = [];
      const items: (ConsolidationStoredPayload & { kind: "belief" | "episode" })[] = [];
      for (const row of result.rows as Row[]) {
        const source = decodePayload(row);
        maintenance.push(source);
        if (row.kind !== null)
          items.push({ ...source, kind: member(row, "kind", ["belief", "episode"] as const) });
      }
      const frozen =
        "consolidationId" in scope
          ? await storedWakeSelection(this.client, scope.tenantId, scope.consolidationId)
          : undefined;
      return {
        items,
        maintenance,
        ...(frozen === undefined ? {} : { wakeSelectionHash: frozen.hash }),
      };
    });
  }

  async payloads(
    scope: ConsolidationJobScope | ConsolidationJobRecord,
    eventIds: readonly string[],
  ): Promise<ReadonlyMap<string, ConsolidationStoredPayload>> {
    if (scope.actorId === null) return this.publicPayloads(scope, eventIds);
    if ("consolidationId" in scope && scope.state === "committed") {
      const historical = await this.transaction(scope.tenantId, scope.worldId, async () => {
        const result = await this.client.query(
          `WITH ${COGNITIVE_OVERLAY_CTE}, sources AS (
             SELECT source FROM clockgrove.consolidation_jobs job
             CROSS JOIN LATERAL jsonb_array_elements(
               coalesce(job.manifest->'items','[]'::jsonb) ||
               coalesce(job.manifest->'publicSources','[]'::jsonb) ||
               coalesce(job.manifest->'maintenance'->'sources','[]'::jsonb)) source
             WHERE job.tenant_id=$1 AND job.world_id=$2 AND job.timeline_id=$3
               AND job.actor_id=$4 AND job.consolidation_id=$6 AND job.state='committed'
           ) SELECT event_id,payload_hash,simulation_time::text AS simulation_time,payload
               FROM cognitive_overlay evidence
              WHERE evidence.actor_id=$4 AND evidence.event_id=ANY($5::text[])
                AND EXISTS (SELECT 1 FROM sources WHERE source->>'eventId'=evidence.event_id
                  AND source->>'payloadHash'=evidence.payload_hash)
                AND clockgrove.consolidation_source_available($1,$2,$3,event_id,payload_hash)`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.actorId,
            [...eventIds],
            scope.consolidationId,
          ],
        );
        return new Map(
          (result.rows as Row[]).map((row) => {
            const payload = decodePayload(row);
            return [payload.eventId, payload] as const;
          }),
        );
      });
      return historical;
    }
    return this.privatePayloads(scope, eventIds, true);
  }

  private async privatePayloads(
    scope: ConsolidationJobScope,
    eventIds: readonly string[],
    ordinaryJob: boolean,
  ): Promise<ReadonlyMap<string, ConsolidationStoredPayload>> {
    if (scope.actorId === null) return this.publicPayloads(scope, eventIds);
    const stored = new Map<string, ConsolidationStoredPayload>();
    return this.transaction(scope.tenantId, scope.worldId, async () => {
      if (!(await this.lockPhysicalActor(scope)) || (await this.actorDead(scope)))
        throw new Error("consolidation private evidence is no longer eligible");
      if (ordinaryJob && "consolidationId" in scope) {
        const eligible = await this.client.query(
          `SELECT state FROM clockgrove.consolidation_jobs
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4
              AND consolidation_id=$5 AND state IN ('manifested','decided') FOR UPDATE`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.actorId, scope.consolidationId],
        );
        if (eligible.rows.length !== 1)
          throw new Error("consolidation private evidence is no longer eligible");
      }
      const result = await this.client.query(
        `WITH ${COGNITIVE_OVERLAY_CTE}
         SELECT event_id, payload_hash, simulation_time::text AS simulation_time, payload
           FROM cognitive_overlay
          WHERE actor_id = $4
            AND event_id = ANY($5::text[])
            AND clockgrove.consolidation_source_available($1,$2,$3,event_id,payload_hash)`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.actorId, [...eventIds]],
      );
      for (const row of result.rows as Row[]) {
        const payload = decodePayload(row);
        stored.set(payload.eventId, payload);
      }
      return stored;
    });
  }

  async cadence(scope: ConsolidationJobScope): Promise<{
    readonly line: string;
    readonly newestEpisode: number | null;
    readonly lastConsolidatedEpisode: number | null;
  }> {
    if (scope.actorId === null) {
      const sources = await this.publicPayloads(scope, undefined, 1);
      return {
        line: await this.transaction(scope.tenantId, scope.worldId, () =>
          readLine(this.client, scope),
        ),
        newestEpisode: [...sources.values()][0]?.simulationTime ?? null,
        lastConsolidatedEpisode: null,
      };
    }
    return this.transaction(scope.tenantId, scope.worldId, async () => {
      const result = await this.client.query(
        `WITH ${COGNITIVE_OVERLAY_CTE}
         SELECT
           (SELECT max(simulation_time)::text FROM cognitive_overlay
             WHERE actor_id = $4
               AND event_type = 'EpisodeRecorded') AS newest_episode,
           (SELECT max((item ->> 'simulationTime')::bigint)::text
              FROM (SELECT manifest FROM clockgrove.consolidation_jobs
                     WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND actor_id = $4
                       AND state = 'committed'
                     ORDER BY slot DESC LIMIT 1) AS latest
              CROSS JOIN LATERAL jsonb_array_elements(latest.manifest -> 'items') AS listed (item)
             WHERE item ->> 'kind' = 'episode') AS last_consolidated_episode`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.actorId],
      );
      const row = result.rows[0] as Row;
      return {
        line: await readLine(this.client, scope),
        newestEpisode: optionalCount(row, "newest_episode"),
        lastConsolidatedEpisode: optionalCount(row, "last_consolidated_episode"),
      };
    });
  }

  async manifest(
    job: ConsolidationJobRecord,
    manifest: ConsolidationManifest,
    manifestHash: string,
  ): Promise<boolean> {
    return this.transaction(job.tenantId, job.worldId, async () => {
      if (!(await this.lockPhysicalActor(job)) || (await this.actorDead(job))) return false;
      if ((await this.lockedState(job)) !== "requested") return false;
      await this.client.query(
        `UPDATE clockgrove.consolidation_jobs
            SET state = 'manifested', manifest = $3::jsonb, manifest_hash = $4, decisions = '[]',
                updated_at = statement_timestamp()
          WHERE tenant_id = $1 AND consolidation_id = $2`,
        [job.tenantId, job.consolidationId, JSON.stringify(manifest), manifestHash],
      );
      return true;
    });
  }

  async checkpointDecision(
    job: ConsolidationJobRecord,
    index: number,
    decision: ConsolidationDecision,
  ): Promise<boolean> {
    return this.transaction(job.tenantId, job.worldId, async () => {
      if (!(await this.lockPhysicalActor(job)) || (await this.actorDead(job))) return false;
      const result = await this.client.query(
        `UPDATE clockgrove.consolidation_jobs
            SET decisions = decisions || jsonb_build_array($5::jsonb),
                updated_at = statement_timestamp()
          WHERE tenant_id = $1 AND consolidation_id = $2 AND world_id = $3
            AND state = 'manifested' AND jsonb_array_length(decisions) = $4
          RETURNING consolidation_id`,
        [job.tenantId, job.consolidationId, job.worldId, index, JSON.stringify(decision)],
      );
      return result.rows.length === 1;
    });
  }

  async decide(
    job: ConsolidationJobRecord,
    decisionCount: number,
    proposals: readonly ConsolidationProposal[],
    proposalsHash: string,
    summary?: SummaryProposal,
    claimChecks?: readonly ConsolidationClaimCheck[],
  ): Promise<boolean> {
    return this.transaction(job.tenantId, job.worldId, async () => {
      if (!(await this.lockPhysicalActor(job)) || (await this.actorDead(job))) return false;
      const result = await this.client.query(
        `UPDATE clockgrove.consolidation_jobs
            SET state = 'decided', proposals = $5::jsonb, proposals_hash = $6, summary = $7::jsonb,
                claim_checks = $8::jsonb,
                updated_at = statement_timestamp()
          WHERE tenant_id = $1 AND consolidation_id = $2 AND world_id = $3
            AND state = 'manifested' AND jsonb_array_length(decisions) = $4
          RETURNING consolidation_id`,
        [
          job.tenantId,
          job.consolidationId,
          job.worldId,
          decisionCount,
          JSON.stringify(proposals),
          proposalsHash,
          summary === undefined ? null : JSON.stringify(summary),
          claimChecks === undefined ? null : JSON.stringify(claimChecks),
        ],
      );
      return result.rows.length === 1;
    });
  }

  async commit(
    job: ConsolidationJobRecord,
    drafts: readonly CognitiveEventDraft[],
    heads: readonly { readonly beliefId: string; readonly revision: number }[],
  ): Promise<
    "committed" | "moved" | "consolidation-stale-belief" | "consolidation-manifest-changed"
  > {
    for (const draft of drafts) {
      if (
        draft.type !== "BeliefRevised" &&
        draft.type !== "ConsolidationRecorded" &&
        draft.type !== "EpisodeAccessibilityChanged"
      )
        throw new TypeError(`a consolidation commits no ${draft.type}`);
      if (draft.actorId !== job.actorId)
        throw new TypeError("a consolidation commits only its own actor's cognition");
    }
    verifyCognitiveEvents(drafts, JOURNAL_EVENT_REGISTRY);
    const authorization = systemAuthorization(job.tenantId, job.worldId);
    const principalId = authorization.principalId;
    const actorScope = job.actorId === null ? undefined : { ...job, actorId: job.actorId };
    const selectionHash = job.manifest?.wakeSelectionHash;
    const candidate =
      selectionHash && actorScope
        ? await this.transaction(job.tenantId, job.worldId, async () => {
            const frozen = await storedWakeSelection(
              this.client,
              job.tenantId,
              job.consolidationId,
            );
            if (!frozen || frozen.hash !== selectionHash) return;
            return readWakeProposal(
              this.client,
              actorScope,
              job.consolidationId,
              job.simulationTime,
              frozen.minimumChoices,
              frozen.windowSize,
              frozen,
            );
          })
        : undefined;
    const capabilities =
      candidate && actorScope
        ? await this.wakeCapabilities?.(actorScope, candidate.participant)
        : undefined;
    return this.transaction(job.tenantId, job.worldId, async () => {
      const stable = await this.lockPhysicalActor(job);
      if (await this.actorDead(job)) {
        await this.endDeadJob(job.tenantId, job.consolidationId);
        return "moved";
      }
      if (!stable) return "moved";
      if ((await this.lockedState(job)) !== "decided") return "moved";
      if (job.rebuild !== undefined) {
        const head = await this.client.query(
          `SELECT current_version FROM clockgrove.actor_documents WHERE tenant_id=$1 AND document_id=$2`,
          [job.tenantId, job.rebuild.documentId],
        );
        if (Number((head.rows[0] as Row | undefined)?.current_version) !== job.rebuild.version)
          return "consolidation-stale-belief";
      }
      await this.lock(`cognitive:${job.tenantId}:${job.worldId}:${job.timelineId}:${job.actorId}`);
      if (heads.length > 0) {
        const current = await this.client.query(
          `SELECT belief_id, revision FROM clockgrove.actor_beliefs
            WHERE tenant_id = $1 AND timeline_id = $2 AND actor_id = $3
              AND belief_id = ANY($4::text[])`,
          [job.tenantId, job.timelineId, job.actorId, heads.map((head) => head.beliefId)],
        );
        const revisions = new Map(
          (current.rows as Row[]).map((row) => [text(row, "belief_id"), row.revision]),
        );
        if (heads.some((head) => (revisions.get(head.beliefId) ?? 0) !== head.revision))
          return "consolidation-stale-belief";
      }
      if (selectionHash) {
        if (!actorScope || !candidate || !capabilities) return "consolidation-manifest-changed";
        await this.client.query("SAVEPOINT distilled_skill");
        if (
          !(await adoptWakeProposal(
            this.client,
            actorScope,
            job.consolidationId,
            job.simulationTime,
            candidate,
            capabilities,
          ))
        ) {
          await this.client.query("ROLLBACK TO SAVEPOINT distilled_skill");
          return "consolidation-manifest-changed";
        }
        await this.client.query("RELEASE SAVEPOINT distilled_skill");
      }
      const revised = drafts
        .filter((draft) => draft.type !== "ConsolidationRecorded")
        .map((draft) => draft.eventId as string)
        .sort();
      // A job that an undo put back commits again, under another ID: the first commit keeps its receipt.
      const line = await readLine(this.client, job);
      const commandId = `${TRUSTED_ID_PREFIX}consolidation:${job.consolidationId}${line.slice(job.timelineId.length)}`;
      const decisionId = await this.recordDecision(job, principalId, commandId, revised);
      for (const draft of drafts) {
        await this.client.query(
          `INSERT INTO clockgrove.cognitive_events (
             tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
             schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id,
             command_id, authority_decision_id)
           SELECT $1, $2, $3, $4, coalesce(max(actor_sequence), 0) + 1, $5, $6, $7, $8::bigint, $9,
                  $10::jsonb, $11, $12, $13, $14
             FROM clockgrove.cognitive_events
            WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND actor_id = $4`,
          [
            job.tenantId,
            job.worldId,
            job.timelineId,
            draft.actorId,
            draft.eventId,
            draft.type,
            draft.schemaVersion,
            draft.simulationTime.toString(),
            draft.privacyClass,
            JSON.stringify(draft.payload),
            draft.payloadHash,
            principalId,
            commandId,
            decisionId,
          ],
        );
        if (draft.type === "BeliefRevised") {
          await this.projectBelief(job, principalId, draft);
          if (draft.schemaVersion === 2) await this.indexForSearch(job.tenantId, draft.eventId);
        }
      }
      if (job.summary != null && job.actorId === null) {
        const adopted = await new PostgreSqlActorDocuments(this.client).summarizeScopeInTransaction(
          authorization,
          job,
        );
        if (adopted.status !== "committed")
          throw new Error(`summary adoption refused: ${adopted.code}`);
      } else if (job.summary != null && job.actorId !== null) {
        const current = await this.client.query(
          `SELECT current_version,path FROM clockgrove.actor_documents
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4
              AND (($5::text IS NULL AND path=$6) OR document_id=$5)`,
          [
            job.tenantId,
            job.worldId,
            job.timelineId,
            job.actorId,
            job.rebuild?.documentId ?? null,
            "guide" in job.summary ? "field-guides/consolidation.md" : "summaries/consolidation.md",
          ],
        );
        const head = current.rows[0] as Row | undefined;
        const adopted = await new PostgreSqlActorDocuments(this.client).summarizeInTransaction(
          authorization,
          {
            ...job,
            actorId: job.actorId,
            principalId,
            changeSetId: `summary:${job.consolidationId}`,
            path:
              head === undefined
                ? "guide" in job.summary
                  ? "field-guides/consolidation.md"
                  : "summaries/consolidation.md"
                : text(head, "path"),
            ...(head === undefined ? {} : { expectedVersion: Number(head.current_version) }),
            proposal: job.summary,
          },
        );
        if (adopted.status !== "committed")
          throw new Error(`summary adoption refused: ${adopted.code}`);
      }
      await this.client.query(
        `UPDATE clockgrove.consolidation_jobs
            SET state = 'committed', committed_event_ids = $3::jsonb, command_id = $4,
                authority_decision_id = $5, updated_at = statement_timestamp()
          WHERE tenant_id = $1 AND consolidation_id = $2`,
        [job.tenantId, job.consolidationId, JSON.stringify(revised), commandId, decisionId],
      );
      return "committed";
    });
  }

  async fail(
    job: ConsolidationJobRecord,
    step: ConsolidationStep,
    code: string,
    claimChecks?: readonly ConsolidationClaimCheck[],
  ): Promise<boolean> {
    return this.transaction(job.tenantId, job.worldId, async () => {
      if (!RUNNING_STATES.includes(job.state)) return false;
      const result = await this.client.query(
        `UPDATE clockgrove.consolidation_jobs
            SET state = 'failed', failed_step = $6, reason = $7,
                claim_checks = COALESCE($8::jsonb, claim_checks), updated_at = statement_timestamp()
          WHERE tenant_id = $1 AND consolidation_id = $2 AND world_id = $3 AND state = $4
            AND jsonb_array_length(decisions) IS NOT DISTINCT FROM $5::integer
          RETURNING consolidation_id`,
        [
          job.tenantId,
          job.consolidationId,
          job.worldId,
          job.state,
          job.decisions?.length ?? null,
          step,
          code,
          claimChecks === undefined ? null : JSON.stringify(claimChecks),
        ],
      );
      return result.rows.length === 1;
    });
  }

  /** Locks the job's row and answers its state; undefined when the world holds no such job. */
  private async lockedState(
    job: ConsolidationJobRecord,
  ): Promise<ConsolidationJobState | undefined> {
    if (await this.actorDead(job)) return undefined;
    const result = await this.client.query(
      `SELECT state FROM clockgrove.consolidation_jobs
        WHERE tenant_id = $1 AND consolidation_id = $2 AND world_id = $3
        FOR UPDATE`,
      [job.tenantId, job.consolidationId, job.worldId],
    );
    const row = result.rows[0] as Row | undefined;
    return row === undefined ? undefined : member(row, "state", CONSOLIDATION_JOB_STATES);
  }

  /**
   * Records the commit's pending receipt, its allowing decision and the committed receipt, as
   * `PostgreSqlIngestionStore` does, returning the decision ID. The job's `decided` state, read under
   * its row lock, means no earlier commit holds the receipt.
   */
  private async recordDecision(
    job: ConsolidationJobRecord,
    principalId: PrincipalId,
    commandId: string,
    revised: readonly string[],
  ): Promise<string> {
    const decisionId = mintAuthorityDecisionId(
      commandId as Parameters<typeof mintAuthorityDecisionId>[0],
    );
    const commandBytes = utf8.encode(
      JSON.stringify([
        "clockgrove-consolidation-commit-v1",
        job.consolidationId,
        job.manifestHash,
        job.proposalsHash,
        revised,
      ]),
    );
    const attribution = {
      principalId,
      effectiveActorId: principalId,
      causalRootActionId: job.consolidationId,
    };
    const target = {
      version: 1,
      tenantId: job.tenantId,
      worldId: job.worldId,
      timelineId: job.timelineId,
      kind: "space",
      id: job.spaceId,
    };
    const receipt = await this.client.query(
      `INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes,
         target_address, routed_space_id, status, provenance, attribution, action_id, correlation_id,
         expected)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', 'attributed', $7::jsonb, $8, $8, '{}')
       ON CONFLICT (tenant_id, command_id) DO NOTHING
       RETURNING command_id`,
      [
        job.tenantId,
        commandId,
        `sha256:${await sha256Hex(commandBytes)}`,
        commandBytes,
        JSON.stringify(target),
        job.spaceId,
        JSON.stringify(attribution),
        job.consolidationId,
      ],
    );
    if (receipt.rows.length === 0)
      throw new Error(
        `consolidation ${job.consolidationId} found its commit receipt already taken`,
      );
    await this.client.query(
      `INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id,
         outcome, world_id, timeline_id, action_id, attribution, inputs)
       VALUES ($1, $2, $3, 'allow', $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [
        job.tenantId,
        decisionId,
        commandId,
        job.worldId,
        job.timelineId,
        job.consolidationId,
        JSON.stringify(attribution),
        JSON.stringify({
          principalId,
          roles: [],
          grants: [],
          privacyCeiling: { version: 1, allowedCategories: ["private_cognition", "public_scene"] },
        }),
      ],
    );
    await this.client.query(
      `UPDATE clockgrove.command_receipts
          SET status = 'committed', authority_decision_id = $3, committed_at = statement_timestamp()
        WHERE tenant_id = $1 AND command_id = $2`,
      [job.tenantId, commandId, decisionId],
    );
    return decisionId;
  }

  /** Moves the belief's current-belief row to this revision, as `PostgreSqlPerceptionStore` does. */
  private async projectBelief(
    job: ConsolidationJobRecord,
    principalId: PrincipalId,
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
        job.tenantId,
        job.worldId,
        job.timelineId,
        draft.actorId,
        payload.beliefId,
        payload.revision,
        draft.eventId,
        payload.confidence,
        payload.status,
        JSON.stringify(draft.payload),
        principalId,
      ],
    );
  }

  /** Writes the search row of a belief revision this transaction inserted, as the perception pass does. */
  private async indexForSearch(tenantId: string, eventId: string): Promise<void> {
    await this.client.query(
      `INSERT INTO clockgrove.cognitive_search (
         tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind, source_id,
         revision, epistemic, content, byte_length, source_hash, principal_id)
       SELECT tenant_id, world_id, timeline_id, actor_id, event_id, actor_sequence, source_kind,
              source_id, revision, epistemic, content, byte_length, source_hash, principal_id
         FROM clockgrove.cognitive_search_journal
        WHERE tenant_id = $1 AND event_id = $2`,
      [tenantId, eventId],
    );
  }

  private async publicPayloads(
    scope: ConsolidationJobScope | ConsolidationJobRecord,
    ids?: readonly string[],
    limit = 512,
    simulationTime = Number.MAX_SAFE_INTEGER,
  ): Promise<ReadonlyMap<string, ConsolidationStoredPayload>> {
    if (!("audience" in scope) || scope.audience === undefined)
      throw new TypeError("shared scope requires audience");
    const audience = scope.audience;
    return this.transaction(scope.tenantId, scope.worldId, async () => {
      if (audience.kind === "family") await ensureWorldGraph(this.client, scope);
      const found = await this.client.query(
        // Newest first, with the costly check only until the limit is reached. OFFSET 0 keeps the check out
        // of the ordered read; an ORDER BY outside it would hide the limit from the planner, which then
        // reads the world's whole record instead of the index.
        `SELECT event_id,payload_hash,simulation_time::text,payload FROM (
           SELECT event_id,payload_hash,simulation_time,payload FROM clockgrove.events e
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND simulation_time <= $9::bigint
              AND e.privacy_class='public_scene' AND ($5<>'space' OR e.space_id=$4)
              AND ($5<>'family' OR e.event_id IN (SELECT edge.source_event_id FROM clockgrove.graph_edges edge
                WHERE edge.tenant_id=$1 AND edge.world_id=$2 AND edge.timeline_id=$3
                  AND edge.access_class='public_scene' AND edge.valid_to IS NULL
                  AND (edge.from_node=$6 AND edge.edge_type IN ('parent-of','member-of') OR edge.to_node=$6 AND edge.edge_type='parent-of')))
              AND ($7::text[] IS NULL OR event_id=ANY($7::text[]))
            ORDER BY e.simulation_time DESC,e.event_id OFFSET 0) e
          WHERE clockgrove.shared_consolidation_source($1,$2,$3,$4,$5,$6,e.event_id,e.payload_hash)
          LIMIT $8`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          audience.kind,
          audience.id,
          ids ?? null,
          limit,
          simulationTime,
        ],
      );
      const facts = new Map<string, NonNullable<ConsolidationStoredPayload["familyFacts"]>>();
      if (audience.kind === "family") {
        const edges = await this.client.query(
          `SELECT source_event_id,edge_id,edge_type,from_node,to_node FROM clockgrove.graph_edges
           WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
             AND source_event_id=ANY($4::text[]) AND access_class='public_scene' AND valid_to IS NULL
             AND (from_node=$5 AND edge_type IN ('parent-of','member-of') OR to_node=$5 AND edge_type='parent-of')
           ORDER BY source_event_id,edge_id LIMIT 512`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            found.rows.map((row) => text(row as Row, "event_id")),
            audience.id,
          ],
        );
        for (const row of edges.rows as Row[]) {
          const eventId = text(row, "source_event_id");
          facts.set(eventId, [
            ...(facts.get(eventId) ?? []),
            {
              edgeId: text(row, "edge_id"),
              type: member(row, "edge_type", ["parent-of", "member-of"] as const),
              from: text(row, "from_node"),
              to: text(row, "to_node"),
            },
          ]);
        }
      }
      return new Map(
        (found.rows as Row[]).map((row) => {
          const source = decodePayload(row);
          return [
            source.eventId,
            audience.kind === "family"
              ? { ...source, familyFacts: facts.get(source.eventId) ?? [] }
              : source,
          ];
        }),
      );
    });
  }

  private async lockPhysicalActor(job: ConsolidationJobScope): Promise<boolean> {
    if (job.actorId === null) return true;
    // Canonical death commits hold this same physical state row before cognition writes.
    // Heads before states, as begin_command.
    const actor = [job.tenantId, job.worldId, job.timelineId, job.actorId];
    const locked = await this.client.query(
      `SELECT held FROM clockgrove.lock_partition_states($1,$2,$3,ARRAY(
         SELECT clockgrove.partitions_holding($1,$2,$3,$4))) AS held`,
      actor,
    );
    if (locked.rows.length === 0) return true;
    // A second statement, so it reads what the commit that held the lock left.
    const present = await this.client.query(
      "SELECT count(*)::integer AS held FROM clockgrove.partitions_holding($1,$2,$3,$4)",
      actor,
    );
    return Number((present.rows[0] as Row).held) >= locked.rows.length;
  }

  // A workflow retry may reach the job before the durable reaction does.
  private async endDeadJob(tenantId: string, consolidationId: string) {
    const result = await this.client.query(
      `UPDATE clockgrove.consolidation_jobs
          SET state='failed', reason='actor_dead', updated_at=statement_timestamp(),
              failed_step=CASE state WHEN 'requested' THEN 'manifest' WHEN 'manifested' THEN 'decide' ELSE 'commit' END
        WHERE tenant_id=$1 AND consolidation_id=$2 AND state IN ('requested','manifested','decided')
        RETURNING ${JOB_COLUMNS}`,
      [tenantId, consolidationId],
    );
    return result.rows[0] as Row | undefined;
  }

  private async actorDead(scope: ConsolidationJobScope): Promise<boolean> {
    if (scope.actorId === null) return false;
    const found = await this.client.query(
      "SELECT NOT clockgrove.runtime_actor_memory_reader($1,$2,$3,$4) AS dead",
      [scope.tenantId, scope.worldId, scope.timelineId, scope.actorId],
    );
    return (found.rows[0] as Row | undefined)?.dead === true;
  }

  private async lock(key: string): Promise<void> {
    await this.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
  }

  private transaction<T>(
    tenantId: string,
    worldId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return withClientTransaction(
      this.client,
      { authorization: systemAuthorization(tenantId, worldId) },
      operation,
    );
  }
}
