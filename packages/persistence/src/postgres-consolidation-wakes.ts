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

export interface WakeRow {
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
  return proposeWake(rows, scope, consolidationId, minimumChoices, windowSize, frozen);
}

export async function proposeWake(
  rows: WakeRow[],
  scope: ConsolidationScope,
  consolidationId: string,
  minimumChoices: number,
  windowSize: number,
  frozen?: ConsolidationWakeSelection,
) {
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

/** Read the exact governed source head. Only the transaction performing adoption locks it. */
export async function currentWakeSource(
  client: PostgreSqlClient,
  scope: ConsolidationScope,
  source: DeclaredWakeRoutine["source"],
  lockHead: boolean,
) {
  const document = await client.query(
    `SELECT v.content FROM clockgrove.actor_documents d JOIN clockgrove.actor_document_versions v
       ON (v.tenant_id,v.document_id,v.version)=(d.tenant_id,d.document_id,d.current_version)
     WHERE (d.tenant_id,d.world_id,d.timeline_id,d.actor_id,d.document_id,d.path,d.current_version)=($1,$2,$3,$4,$5,$6,$7)
       AND v.source_hash=$8 AND d.kind='skill' AND d.state='active' ${lockHead ? "FOR UPDATE OF d" : ""}`,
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
  return (document.rows[0] as { content: string } | undefined)?.content;
}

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
  const content = await currentWakeSource(client, scope, source, true);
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

/** Compile both historical versions from their exact retained bytes. Current source heads, actor
 * permissions, retirement and expiry govern future use; they cannot change what this job committed. */
export async function verifyWakeBinding(
  client: PostgreSqlClient,
  scope: ConsolidationScope,
  jobId: string,
  simulationTime: number,
  candidate: NonNullable<Awaited<ReturnType<typeof readWakeProposal>>>,
) {
  const { declaration, proposed } = candidate;
  const original = declaration.source;
  const result = await client.query(
    `SELECT origin.content AS original_content, b.source_document_id,b.source_hash,b.artifact_hash,
      version.content AS generated_content, artifact.artifact_bytes
      FROM clockgrove.actor_policy_bindings b
      JOIN clockgrove.compiled_policy_artifacts artifact USING(tenant_id,world_id,artifact_hash)
      JOIN clockgrove.actor_document_versions version ON (version.tenant_id,version.world_id,version.timeline_id,version.actor_id,version.document_id,version.version,version.source_hash)
        =(b.tenant_id,b.world_id,b.timeline_id,b.actor_id,b.source_document_id,b.source_version,b.source_hash)
      JOIN clockgrove.actor_documents target ON target.tenant_id=b.tenant_id AND target.document_id=b.source_document_id
      JOIN clockgrove.document_change_sets change ON change.tenant_id=version.tenant_id AND change.change_set_id=version.change_set_id
      JOIN clockgrove.actor_document_versions origin ON (origin.tenant_id,origin.world_id,origin.timeline_id,origin.actor_id,origin.document_id,origin.version,origin.source_hash)
        =(b.tenant_id,b.world_id,b.timeline_id,b.actor_id,$8,$9,$10)
      JOIN clockgrove.actor_documents source ON source.tenant_id=origin.tenant_id AND source.document_id=origin.document_id
      WHERE (b.tenant_id,b.world_id,b.timeline_id,b.actor_id,b.binding_id,b.adopted_at,b.source_version)=($1,$2,$3,$4,$5,$6,1)
        AND target.path=$7 AND target.kind='skill' AND version.state='active' AND source.path=$11 AND source.kind='skill' AND origin.state='active'
        AND b.principal_id='system:world:'||b.world_id AND change.change_set_id=$12 AND change.principal_id=b.principal_id AND change.status='committed'`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.actorId,
      `distilled:${jobId}`,
      simulationTime,
      proposed.path,
      original.documentId,
      original.version,
      original.sourceHash,
      original.path,
      `distillation:${jobId}`,
    ],
  );
  const row = result.rows[0] as
    | {
        original_content: string;
        source_document_id: string;
        source_hash: string;
        artifact_hash: string;
        generated_content: string;
        artifact_bytes: Uint8Array;
      }
    | undefined;
  if (!row || row.generated_content !== proposed.content) return false;
  const originalCompile = compileSkillPolicy(
    { ...original, state: "active", content: row.original_content },
    declaration.requiredCapabilities,
  );
  if (
    originalCompile.status !== "compiled" ||
    !candidate.citedDeclarations.every((observation) =>
      declaredWakeRuleMatches(originalCompile, observation),
    )
  )
    return false;
  const generatedCompile = compileSkillPolicy(
    {
      documentId: row.source_document_id,
      path: proposed.path,
      version: 1,
      sourceHash: row.source_hash,
      state: "active",
      content: proposed.content,
    },
    declaration.requiredCapabilities,
  );
  if (generatedCompile.status !== "compiled" || generatedCompile.artifactHash !== row.artifact_hash)
    return false;
  const expected = canonicalBytes(generatedCompile.artifact);
  return (
    expected.byteLength === row.artifact_bytes.byteLength &&
    expected.every((byte, index) => byte === row.artifact_bytes[index])
  );
}
