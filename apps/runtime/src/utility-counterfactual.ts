import {
  decodeCanonicalNode,
  InspectionIntegrityError,
  type RuntimeAuthorizationContext,
  retainedTraces,
} from "@clockgrove/application";
import { decodePublicRoutineDraft, type UtilityCounterfactualRequest } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { DecisionTrace } from "@clockgrove/domain";
import {
  type CapturedUtilityDecision,
  canonicalBytes,
  replayUtilityCounterfactual,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  readUtilityInput,
  withClientTransaction,
} from "@clockgrove/persistence";

/** Compare the exact private input and the independent, hash-checked receipt draft before projecting results. */
export function compareUtilityDraft(
  client: PostgreSqlClient,
  input: UtilityCounterfactualRequest,
  context: TrustedExecutionContext,
  authorization: RuntimeAuthorizationContext,
) {
  const { scope, previewTimelineId, commandId, draftIndex } = input;
  const keys = [
    scope.tenantId,
    scope.worldId,
    scope.timelineId,
    scope.spaceId,
    context.worldMembershipId,
    previewTimelineId,
    commandId,
    draftIndex,
  ];
  const permitted = "clockgrove.utility_counterfactual_preview($1,$2,$3,$4,$5,$6,$7,$8)";
  const unavailable = { status: "unavailable", reason: "source-or-preview-unavailable" } as const;
  return withClientTransaction(client, { authorization }, async () => {
    const source = await client.query(
      `SELECT d.partition_id,d.input_hash,r.result FROM clockgrove.decision_utility_inputs d
      JOIN clockgrove.timeline_partitions p USING(tenant_id,timeline_id,partition_id)
      JOIN clockgrove.command_receipts r USING(tenant_id,command_id)
      WHERE (d.tenant_id,p.world_id,d.timeline_id,p.space_id,d.command_id,d.draft_index)=($1,$2,$3,$4,$7,$8)
        AND ${permitted}`,
      keys,
    );
    const row = source.rows[0] as
      | { partition_id: string; input_hash: string; result: unknown }
      | undefined;
    if (!row) return unavailable;
    const document = await readUtilityInput(client, {
      tenantId: scope.tenantId,
      timelineId: scope.timelineId,
      partitionId: row.partition_id,
      commandId,
      draftIndex,
    });
    if (document === undefined) return { status: "baseline_mismatch" } as const;
    let capture: CapturedUtilityDecision;
    let trace: DecisionTrace;
    try {
      capture = decodeCanonicalNode(document) as CapturedUtilityDecision;
      const retained = retainedTraces(commandId, row.result);
      if (retained.status !== "available") return unavailable;
      const drafts = decodeCanonicalNode(retained.drafts) as {
        kind: string;
        decision: DecisionTrace;
      }[];
      const draft = drafts[draftIndex];
      if (draft?.kind !== "routine") return unavailable;
      trace = draft.decision;
    } catch (error) {
      if (error instanceof InspectionIntegrityError)
        return { status: "baseline_mismatch" } as const;
      return { status: "unavailable", reason: "incompatible-input" } as const;
    }
    const result = replayUtilityCounterfactual(capture, trace, input.interventions);
    if (result.status !== "compared") return result;
    const evidence = {
      version: 1,
      evaluator: result.scope.evaluator,
      evaluatorVersion: result.scope.version,
      commandHash: sha256Hex(new TextEncoder().encode(commandId)),
      draftIndex,
      inputHash: row.input_hash,
      manifestHash: sha256Hex(canonicalBytes(capture.manifest)),
      intervention: result.intervention,
      actual: sha256Hex(canonicalBytes(result.actual.trace)),
      hypothetical: sha256Hex(canonicalBytes(result.hypothetical.trace)),
      actualOutcome: result.actual.trace.selectedAction.kind,
      hypotheticalOutcome: result.hypothetical.trace.selectedAction.kind,
      selection: result.selection,
      modelCalls: 0,
    };
    const written = await client.query(
      `SELECT clockgrove.record_inspector_access($2,$6,$4,NULL,'allow','served','counterfactual-why',$9) WHERE ${permitted}`,
      [...keys, JSON.stringify(evidence)],
    );
    if (!written.rows.length) return unavailable;
    return {
      ...result,
      previewTimelineId,
      privacyClass: "private_cognition" as const,
      actual: {
        label: "actual",
        trace: decodePublicRoutineDraft(
          { kind: "routine", decision: result.actual.trace },
          draftIndex,
        ),
      },
      hypothetical: {
        label: "hypothetical",
        trace: decodePublicRoutineDraft(
          { kind: "routine", decision: result.hypothetical.trace },
          draftIndex,
        ),
      },
    };
  });
}
