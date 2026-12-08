import {
  type ConsolidationScope,
  type ConsolidationWakeSelection,
  canonicalBytes,
  compileSkillPolicy,
  distillDecisionChoices,
  evaluateCompiledPolicy,
} from "@clockgrove/application";
import {
  CONSOLIDATION_MAX_MANIFEST_ITEMS,
  type DeclaredWakeRoutine,
  type DistillationDecisionChoice,
  decodeOpaqueId,
  type PolicyCompileResult,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { PostgreSqlActorDocuments } from "./postgres-actor-documents.js";
import { PostgreSqlPolicyBindings } from "./postgres-policy-bindings.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { sha256Hex } from "./r2-bucket.js";

interface WakeRow {
  readonly event_id: string;
  readonly payload_hash: string;
  readonly choice_status: DistillationDecisionChoice["status"];
  readonly choice: DistillationDecisionChoice["choice"];
  readonly declared_routine: DeclaredWakeRoutine | null;
  readonly session_id: string | null;
  readonly principal_id: string | null;
}

/** The bounded window is read only under a scoped world-system transaction. */
export async function readWakeProposal(
  client: PostgreSqlClient,
  scope: ConsolidationScope,
  consolidationId: string,
  simulationTime: number,
  minimumChoices: number,
  windowSize: number,
  frozen?: ConsolidationWakeSelection,
) {
  const rows = (
    await client.query("SELECT * FROM clockgrove.consolidation_wake_window($1,$2,$3,$4,$5,$6)", [
      scope.worldId,
      scope.timelineId,
      scope.actorId,
      simulationTime,
      CONSOLIDATION_MAX_MANIFEST_ITEMS + 1,
      frozen?.eventIds ?? null,
    ])
  ).rows as WakeRow[];
  // An unknown older vote may belong to this band. A full newer band can still qualify.
  const unknown = rows.findIndex((row) => row.declared_routine === null);
  const size = Math.min(unknown < 0 ? rows.length : unknown, CONSOLIDATION_MAX_MANIFEST_ITEMS);
  const window = rows.slice(0, size);
  const newest = window[0];
  if (
    window.length < minimumChoices ||
    !newest?.declared_routine ||
    !newest.principal_id ||
    !newest.session_id
  )
    return;
  const hasOlderChoices = frozen?.hasOlderChoices ?? rows.length > size;
  const bindingScope = {
    tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
    worldId: decodeOpaqueId(scope.worldId, "WorldId"),
    timelineId: decodeOpaqueId(scope.timelineId, "TimelineId"),
    actorId: decodeOpaqueId(scope.actorId, "ObjectId"),
  };
  const choices = window.map((row, index) => {
    const declaration = row.declared_routine!;
    return {
      ...declaration,
      scope: bindingScope,
      eventId: row.event_id,
      // Dense rank in this frozen actor window, ordered by transaction and journal position.
      actorSequence: size - index,
      status: row.choice_status,
      choice: row.choice,
    };
  });
  const proposed = distillDecisionChoices({
    scope: bindingScope,
    consolidationId,
    choices,
    hasOlderChoices,
    policy: { distillationMinimumChoices: minimumChoices, distillationWindow: windowSize },
    // Only a provisional compile of the observed declaration. Adoption checks current grants.
    grantedCapabilities: newest.declared_routine.requiredCapabilities,
  });
  if (proposed.status !== "proposed") return;
  const chosen = new Set(proposed.choiceEventIds);
  if (
    window.some(
      (row) =>
        chosen.has(row.event_id) &&
        (row.declared_routine?.artifactHash !== newest.declared_routine!.artifactHash ||
          row.declared_routine.ruleIndex !== newest.declared_routine!.ruleIndex ||
          !row.principal_id ||
          !row.session_id),
    )
  )
    return;
  const eventIds = window.map((row) => row.event_id);
  const selection: ConsolidationWakeSelection = {
    eventIds,
    hasOlderChoices,
    minimumChoices,
    windowSize,
    hash: await sha256Hex(
      canonicalBytes([
        window.map((row) => [row.event_id, row.payload_hash]),
        hasOlderChoices,
        minimumChoices,
        windowSize,
      ]),
    ),
  };
  if (frozen && frozen.hash !== selection.hash) return;
  return {
    selection,
    proposed,
    declaration: newest.declared_routine,
    citedDeclarations: window
      .filter((row) => chosen.has(row.event_id))
      .map((row) => row.declared_routine!),
    bindingScope,
    participant: { sessionId: newest.session_id, principalId: newest.principal_id },
  };
}

export async function storedWakeSelection(
  client: PostgreSqlClient,
  tenantId: string,
  jobId: string,
) {
  const result = await client.query(
    'SELECT event_ids AS "eventIds", has_older_choices AS "hasOlderChoices", minimum_choices AS "minimumChoices", window_size AS "windowSize", selection_hash AS hash FROM clockgrove.consolidation_wake_inputs WHERE tenant_id=$1 AND consolidation_id=$2',
    [tenantId, jobId],
  );
  return result.rows[0] as ConsolidationWakeSelection | undefined;
}

/** Verify the precise frozen rule, its inputs and the action it actually offered. */
export function declaredWakeRuleMatches(
  original: Extract<PolicyCompileResult, { status: "compiled" }>,
  declaration: DeclaredWakeRoutine,
) {
  const { outcome } = evaluateCompiledPolicy(original, declaration.inputManifest);
  if (
    outcome.status !== "proposed" ||
    outcome.ruleIndex !== declaration.ruleIndex ||
    original.artifactHash !== declaration.artifactHash
  )
    return false;
  const actual = canonicalBytes([
    original.artifact.source,
    original.artifact.inputs,
    original.artifact.requiredCapabilities,
    outcome.proposal,
  ]);
  const frozen = canonicalBytes([
    declaration.source,
    declaration.inputs,
    declaration.requiredCapabilities,
    declaration.proposal,
  ]);
  return actual.length === frozen.length && actual.every((byte, index) => byte === frozen[index]);
}

export type WakeCapabilityReader = (
  scope: ConsolidationScope,
  participant: { sessionId: string; principalId: string },
) => Promise<readonly string[] | undefined>;

/** Both source-head verification and the two governed writes share the job's transaction. */
export async function adoptWakeProposal(
  client: PostgreSqlClient,
  scope: ConsolidationScope,
  jobId: string,
  simulationTime: number,
  candidate: NonNullable<Awaited<ReturnType<typeof readWakeProposal>>>,
  capabilities: readonly string[],
) {
  const { source } = candidate.declaration;
  const document = await client.query(
    `SELECT v.content FROM clockgrove.actor_documents d JOIN clockgrove.actor_document_versions v
       ON (v.tenant_id,v.document_id,v.version)=(d.tenant_id,d.document_id,d.current_version)
     WHERE (d.tenant_id,d.world_id,d.timeline_id,d.actor_id,d.document_id,d.path,d.current_version)=($1,$2,$3,$4,$5,$6,$7)
       AND v.source_hash=$8 AND d.kind='skill' AND d.state='active' FOR UPDATE OF d`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.actorId,
      source.documentId,
      source.path,
      source.version,
      source.sourceHash,
    ],
  );
  const content = (document.rows[0] as { content: string } | undefined)?.content;
  if (!content) return false;
  const original = compileSkillPolicy({ ...source, state: "active", content }, capabilities);
  if (
    original.status !== "compiled" ||
    !candidate.citedDeclarations.every((declaration) =>
      declaredWakeRuleMatches(original, declaration),
    )
  )
    return false;
  const principalId = `system:world:${scope.worldId}`;
  const write = await new PostgreSqlActorDocuments(client).apply({
    ...scope,
    principalId,
    personaId: null,
    changeSetId: `distillation:${jobId}`,
    proposer: { kind: "operator" },
    operations: [
      { op: "create", path: candidate.proposed.path, content: candidate.proposed.content },
    ],
  });
  if (write.status !== "committed" || !write.documents[0]) return false;
  const binding = await new PostgreSqlPolicyBindings(client).adoptInTransaction({
    scope: candidate.bindingScope,
    bindingId: `distilled:${jobId}`,
    sourceDocumentId: write.documents[0].documentId,
    sourceVersion: 1,
    adoptedAt: BigInt(simulationTime) as SimTimeMs,
    grantedCapabilities: capabilities,
  });
  return binding.status === "adopted";
}
