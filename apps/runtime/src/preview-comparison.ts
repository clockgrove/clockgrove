import {
  AuthorizationRefusedError,
  BranchRefusedError,
  canonicalBytes,
  compareRecordedPreviewDecisionStep,
  decodeCanonicalDocument,
  FORK_AUTHOR_GRANT,
  type ForkManifest,
  InspectionIntegrityError,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
  retainedTraces,
  verifyPreviewControlCut,
  type WorldCommandResult,
} from "@clockgrove/application";
import {
  type CommandEnvelope,
  type CommandId,
  type PreviewDecisionComparison,
  type PreviewDecisionComparisonRequest,
  type PrincipalId,
  type TimelineId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { canonicalSerialize, sha256Hex } from "@clockgrove/kernel";
import {
  type InspectorAccess,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  withClientTransaction,
} from "@clockgrove/persistence";
import { INSPECT_GRANT, recordedWhyTraces } from "./inspector.js";
import { assertWorldCommandContext } from "./world-commands.js";

type Input = PreviewDecisionComparisonRequest;
const unavailable = { label: "consequence", status: "unavailable" } as const;

export class PostgreSqlPreviewComparison {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(private readonly client: PostgreSqlClient) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  async inspect(
    input: Input,
    context: TrustedExecutionContext,
  ): Promise<PreviewDecisionComparison> {
    await this.audit.admit(context);
    let decision: InspectorAccess["decision"] = "allow";
    let reason: InspectorAccess["reasonCode"] = "failed";
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
      assertWorldCommandContext(context, input.scope, FORK_AUTHOR_GRANT);
      const result = await withClientTransaction(
        this.client,
        {
          authorization: context,
          begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
        },
        () => this.compare(input, context),
      );
      reason = result.status === "withheld" ? "withheld" : "served";
      return result;
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) {
        decision = "deny";
        reason = "authority-mismatch";
      }
      throw error;
    } finally {
      await this.audit.record(context, comparisonAccess(input, decision, reason));
    }
  }

  deny(input: Input, principalId: PrincipalId, denial: RuntimeAuthorizationDenial | undefined) {
    return this.audit.record(
      { tenantId: input.scope.tenantId, principalId, privacyCeiling: NO_PRIVACY_CEILING },
      comparisonAccess(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }

  private async compare(
    input: Input,
    context: TrustedExecutionContext,
  ): Promise<PreviewDecisionComparison> {
    const { scope, previewTimelineId, controlTimelineId, changesetId } = input;
    const pair = [previewTimelineId, controlTimelineId];
    const { rows } = await this.client.query(
      `SELECT b.*, permission.* FROM unnest($6::text[]) AS b(timeline)
       CROSS JOIN LATERAL clockgrove.preview_comparison_access($1,$2,$3,$4,$5,b.timeline) permission`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        context.worldMembershipId,
        pair,
      ],
    );
    const access = rows as {
      timeline: string;
      private_evidence: boolean;
      without_changeset: boolean;
    }[];
    if (access.length !== 2)
      throw new AuthorizationRefusedError("authorized sibling forks required");
    if (previewTimelineId === controlTimelineId)
      throw new BranchRefusedError("branch_base_mismatch");
    if (access.some((row) => !row.private_evidence))
      return { label: "consequence", status: "withheld" };
    if (!access.find((row) => row.timeline === controlTimelineId)?.without_changeset)
      throw new BranchRefusedError("branch_base_mismatch");

    const stored = await this.client.query(
      `SELECT branch_timeline_id,manifest,manifest_hash FROM clockgrove.fork_manifests
       WHERE tenant_id=$1 AND world_id=$2 AND parent_timeline_id=$3 AND branch_timeline_id=ANY($4::text[])`,
      [scope.tenantId, scope.worldId, scope.timelineId, pair],
    );
    const fork = (id: TimelineId) => {
      const rows = stored.rows as {
        branch_timeline_id: string;
        manifest: ForkManifest;
        manifest_hash: string;
      }[];
      const row = rows.find((r) => r.branch_timeline_id === id);
      if (!row) throw new BranchRefusedError("timeline_missing");
      return { branchTimelineId: id, manifest: row.manifest, manifestHash: row.manifest_hash };
    };
    const preview = fork(previewTimelineId);
    const control = fork(controlTimelineId);
    verifyPreviewControlCut(scope, preview, control);
    const cut = preview.manifest.partitionHeads.find((head) => head.spaceId === scope.spaceId);
    if (!cut) throw new BranchRefusedError("branch_base_mismatch");

    // Keep private receipt payloads in the database here. Only the named physical steps need traces.
    const application = await this.client.query(
      `SELECT a->>'manifestHash' AS cut, a->>'status' AS status, a->>'branchStatus' AS branch_status,
        ARRAY(SELECT jsonb_build_array(c#>>'{receipt,result,projectionDelta,fromRevision}',
          c#>>'{receipt,result,projectionDelta,toRevision}',c#>>'{receipt,status}')
          FROM jsonb_array_elements(a->'commands') WITH ORDINALITY AS step(c,ordinal) ORDER BY ordinal) AS revisions
        FROM clockgrove.read_changeset_application($1,$2,$3,$4,$5,$6) a WHERE a IS NOT NULL`,
      [
        scope.tenantId,
        scope.worldId,
        previewTimelineId,
        scope.spaceId,
        context.worldMembershipId,
        changesetId,
      ],
    );
    const plan = application.rows[0] as
      | {
          cut: string;
          status: string;
          branch_status: string;
          revisions: [string, string, string][];
        }
      | undefined;
    if (!plan) return unavailable;
    if (plan.branch_status === "applying") throw new BranchRefusedError("branch_apply_pending");
    if (plan.branch_status === "apply_failed") throw new BranchRefusedError("branch_apply_failed");
    if (plan.branch_status !== "ready" || plan.status !== "ready") return unavailable;
    if (plan.cut !== preview.manifestHash) throw new BranchRefusedError("branch_base_mismatch");
    let previewRevision = cut.stateRevision;
    for (const [from, to, status] of plan.revisions) {
      if (status !== "committed" || from !== previewRevision || typeof to !== "string")
        return unavailable;
      previewRevision = to;
    }

    const left = await this.step(
      input,
      controlTimelineId,
      input.controlCommandId,
      cut.stateRevision,
    );
    const right = await this.step(
      input,
      previewTimelineId,
      input.previewCommandId,
      previewRevision,
    );
    if (!left || !right) return unavailable;
    if (canonicalSerialize(left.bounds) !== canonicalSerialize(right.bounds))
      throw new BranchRefusedError("branch_base_mismatch");
    return compareRecordedPreviewDecisionStep(
      scope,
      input.actorId,
      BigInt(input.through),
      { ...left, fork: control, ceiling: context.privacyCeiling },
      { ...right, fork: preview, ceiling: context.privacyCeiling },
    );
  }

  private async step(input: Input, timelineId: TimelineId, commandId: CommandId, from: string) {
    const scope = { ...input.scope, timelineId };
    const { rows } = await this.client.query(
      `SELECT command_bytes, request_hash, result->'value' AS value, result->'projectionDelta' AS delta
       FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2
       AND target_address->>'worldId'=$3 AND target_address->>'timelineId'=$4
       AND status='committed' AND result#>>'{projectionDelta,fromRevision}'=$5`,
      [scope.tenantId, commandId, scope.worldId, timelineId, from],
    );
    const row = rows[0] as
      | {
          command_bytes: Uint8Array;
          request_hash: string;
          value: WorldCommandResult["value"];
          delta: unknown;
        }
      | undefined;
    if (!row) return;
    if (row.request_hash !== "sha256:" + sha256Hex(row.command_bytes))
      throw new InspectionIntegrityError(commandId, "traces");
    const request = decodeCanonicalDocument(row.command_bytes) as {
      scope?: Input["scope"];
      command?: CommandEnvelope<string, { targetTime?: bigint }>;
    };
    const { command } = request;
    if (
      !request.scope ||
      canonicalSerialize(request.scope) !== canonicalSerialize(scope) ||
      command?.commandId !== commandId ||
      command.type !== "world.advance" ||
      command.payload.targetTime !== BigInt(input.through)
    )
      return;
    if (
      row.value.status !== "committed" ||
      !row.value.complete ||
      row.value.simulationTime !== input.through
    )
      return;
    const traces = recordedWhyTraces(
      commandId,
      retainedTraces(commandId, { projectionDelta: row.delta }),
    );
    if (traces.status !== "available") return;
    return {
      bounds: command.payload,
      advance: { commandId, outcome: "committed" as const, value: row.value },
      why: {
        ...scope,
        commandId,
        receiptStatus: "committed" as const,
        traces,
      },
    };
  }
}

function comparisonAccess(
  input: Input,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  // One bounded identity for this precise request; private actor and command IDs stay out of the audit.
  return {
    ...input.scope,
    subject: "preview-comparison",
    entryId: sha256Hex(canonicalBytes(input)),
    decision,
    reasonCode,
  };
}
