import {
  AuthorizationRefusedError,
  BranchRefusedError,
  canonicalBytes,
  compareRecordedPreviewDecisionStep,
  decodeCanonicalDocument,
  decodeStateRows,
  decodeStoredPartitionDocument,
  type EncodedPartitionState,
  FORK_AUTHOR_GRANT,
  type ForkManifest,
  type ForkResult,
  InspectionIntegrityError,
  isExperimentalPreview,
  NO_PRIVACY_CEILING,
  pairedPreviewRunKey,
  type RuntimeAuthorizationDenial,
  type RuntimeAuthorizationScope,
  retainedTraces,
  verifyPreviewControlCut,
  type WorldCommandResult,
  worldStateHashMatches,
} from "@clockgrove/application";
import {
  type CommandEnvelope,
  type CommandId,
  type ComparedPartitionMetrics,
  decodeOpaqueId,
  type PairedPreviewAdvanceRequest,
  PREVIEW_METRICS_LIMITS,
  PREVIEW_PHYSICAL_LIMITS,
  type PreviewDecisionComparison,
  type PreviewDecisionComparisonRequest,
  type PreviewRuleExperiment,
  type PrincipalId,
  type TimelineId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  previewPartitionMetrics,
  storedPreviewChangeset,
  storedPreviewIntent,
} from "@clockgrove/domain";
import { canonicalSerialize, sha256Hex } from "@clockgrove/kernel";
import {
  type InspectorAccess,
  type PostgreSqlBranchTimelines,
  PostgreSqlChangesetApplications,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  withClientTransaction,
} from "@clockgrove/persistence";
import { INSPECT_GRANT, recordedWhyTraces } from "./inspector.js";
import { compareActorCognition } from "./preview-actor-cognition.js";
import { compareCausalEvents } from "./preview-causal-events.js";
import {
  recordedDispatchIntents,
  recordedExecutionWork,
  recordedPairedExecution,
  recordedWindowDraws,
} from "./preview-execution-evidence.js";
import {
  checkLinkedHeads,
  linkedIntervalStart,
  recordedPreviewStep,
} from "./preview-linked-step.js";
import {
  physicalComparisonPage,
  pinnedPhysicalRules,
  publicPhysicalRecords,
} from "./preview-physical-diff.js";
import { assertWorldCommandContext } from "./world-commands.js";

type Input = PreviewDecisionComparisonRequest;
type PairInput = Pick<Input, "scope" | "previewTimelineId" | "controlTimelineId" | "changesetId">;
const unavailable = { label: "consequence", status: "unavailable" } as const;

export class PostgreSqlPreviewComparison {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly replay?: PostgreSqlBranchTimelines["comparisonHistory"],
  ) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  /** Immediate physical consequences of a hand-authored application, without advancing time.
   * Both states are reconstructed at immutable receipt cuts; the ordinary comparison limits,
   * author access and inspector audit apply. Later simulation comparisons keep their run API. */
  async inspectAuthoring(
    context: TrustedExecutionContext,
    scope: RuntimeAuthorizationScope,
    cut: ForkResult,
    branches: PostgreSqlBranchTimelines,
    id: string,
  ) {
    if (!context.timelineId || !context.worldMembershipId)
      throw new AuthorizationRefusedError("current live author required");
    const membershipId = context.worldMembershipId;
    const live = { ...scope, timelineId: context.timelineId };
    return this.auditedRead(
      live,
      context,
      cut.manifestHash,
      async () => {
        assertWorldCommandContext(context, live, FORK_AUTHOR_GRANT);
        assertWorldCommandContext(context, live, INSPECT_GRANT);
        if (
          cut.branchTimelineId !== scope.timelineId ||
          cut.manifest.parentTimelineId !== context.timelineId
        )
          throw new BranchRefusedError("branch_base_mismatch");
        const head = cut.manifest.partitionHeads.find((head) => head.spaceId === scope.spaceId);
        if (!head) throw new BranchRefusedError("branch_base_mismatch");
        const application = await new PostgreSqlChangesetApplications(this.client).read(
          context,
          { ...scope, membershipId },
          id,
        );
        if (
          !application ||
          application.status !== "ready" ||
          application.manifestHash !== cut.manifestHash
        )
          throw new BranchRefusedError("branch_base_mismatch");
        const receipt = application.commands.at(-1);
        if (!receipt?.receipt || receipt.receipt.status !== "committed")
          throw new BranchRefusedError("branch_base_mismatch");
        const sequence = await withClientTransaction(
          this.client,
          { authorization: context, begin: "BEGIN READ ONLY" },
          () =>
            this.client.query(
              `SELECT coalesce(max(partition_sequence),$5)::text AS sequence FROM clockgrove.events
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4
         AND command_id=ANY($6::text[])`,
              [
                scope.tenantId,
                scope.worldId,
                scope.timelineId,
                head.partitionId,
                head.headSequence,
                application.commands.map((command) => command.commandId),
              ],
            ),
        );
        const end = (sequence.rows[0] as { sequence: string }).sequence;
        const replayScope = { ...scope, partitionId: head.partitionId };
        const original = await branches.comparisonHistory(
          context,
          replayScope,
          cut.manifestHash,
          BigInt(head.headSequence),
        );
        const applied = await branches.comparisonHistory(
          context,
          replayScope,
          cut.manifestHash,
          BigInt(end),
        );
        if (!original || !applied) throw new BranchRefusedError("branch_base_mismatch");
        const { left, right } = await withClientTransaction(
          this.client,
          { authorization: context, begin: "BEGIN READ ONLY" },
          async () => {
            const installed = await pinnedPhysicalRules(this.client, cut.manifest);
            const left = await publicPhysicalRecords(
              this.client,
              original,
              cut.manifest,
              head,
              head.headSequence,
              installed,
            );
            const right = await publicPhysicalRecords(
              this.client,
              applied,
              cut.manifest,
              head,
              end,
              installed,
            );
            return { left, right };
          },
        );
        const input = {
          section: "physical-diff" as const,
          scope: live,
          previewTimelineId: scope.timelineId,
          controlTimelineId: context.timelineId,
          changesetId: decodeOpaqueId(id, "ChangesetId"),
          previewCommandId: decodeOpaqueId(receipt.commandId, "CommandId"),
          controlCommandId: decodeOpaqueId(
            `trusted:fork:${cut.manifest.forkRequestId}`,
            "CommandId",
          ),
          through: cut.manifest.forkSimulationTime,
          limit: PREVIEW_PHYSICAL_LIMITS.page,
        };
        const pages = [physicalComparisonPage(input, left, right)];
        while (pages.at(-1)?.nextCursor)
          pages.push(
            physicalComparisonPage({ ...input, cursor: pages.at(-1)!.nextCursor! }, left, right),
          );
        return {
          manifestHash: cut.manifestHash,
          changesetHash: application.changesetHash,
          receipts: application.commands.map((command) => command.commandId),
          pages,
        };
      },
      () => "served",
      false,
    );
  }

  async inspect(
    input: Input,
    context: TrustedExecutionContext,
  ): Promise<PreviewDecisionComparison> {
    return this.auditedRead(
      input.scope,
      context,
      comparisonAccess(input, "allow", "served").entryId,
      () => this.compare(input, context),
      (result) => (result.status === "withheld" ? "withheld" : "served"),
    );
  }

  private async auditedRead<T>(
    scope: Input["scope"],
    context: TrustedExecutionContext,
    entryId: string,
    read: () => Promise<T>,
    resultReason: (value: T) => InspectorAccess["reasonCode"],
    transactional = true,
  ) {
    await this.audit.admit(context);
    let decision: InspectorAccess["decision"] = "allow";
    let reason: InspectorAccess["reasonCode"] = "failed";
    try {
      assertWorldCommandContext(context, scope, INSPECT_GRANT);
      assertWorldCommandContext(context, scope, FORK_AUTHOR_GRANT);
      const result = transactional
        ? await withClientTransaction(
            this.client,
            { authorization: context, begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" },
            read,
          )
        : await read();
      reason = resultReason(result);
      return result;
    } catch (error) {
      if (error instanceof AuthorizationRefusedError) {
        decision = "deny";
        reason = "authority-mismatch";
      }
      throw error;
    } finally {
      await this.audit.record(context, {
        ...scope,
        subject: "preview-comparison",
        entryId,
        decision,
        reasonCode: reason,
      });
    }
  }

  deny(
    input: Input,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ) {
    return this.audit.record(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      comparisonAccess(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }

  /** Resolve both unchanged inputs before admitting a bounded, author-requested execution. */
  async prepare(input: PairedPreviewAdvanceRequest, context: TrustedExecutionContext) {
    assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
    assertWorldCommandContext(context, input.scope, FORK_AUTHOR_GRANT);
    return withClientTransaction(
      this.client,
      {
        authorization: context,
        begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      },
      async () => {
        const pair = await this.pair(input, context);
        if (pair.status !== "ready") return pair;
        if (input.previousRunId === undefined)
          return {
            ...pair,
            startTime: pair.cut.simulationTime,
            controlRevision: pair.cut.stateRevision,
          };
        const prior = await recordedPreviewStep(
          this.client,
          input,
          context.principalId,
          input.previousRunId,
        );
        if (input.action === "advance" || input.action === "prepare")
          await checkLinkedHeads(
            this.client,
            input,
            context.principalId,
            prior,
            pair.cut.partitionId,
          );
        return {
          ...pair,
          startTime: prior.through,
          controlRevision: prior.control.revision,
          previewRevision: prior.preview.revision,
        };
      },
    );
  }

  /** An authenticated first interval, its original edit and the sealed parent cut for a separate experiment. */
  async experimentSource(input: PreviewRuleExperiment, context: TrustedExecutionContext) {
    return this.auditedRead(
      input.scope,
      context,
      sha256Hex(canonicalBytes({ section: "experimental-source", input })),
      async () => {
        const source = await this.pair(input, context, true);
        if (source.status === "withheld")
          throw new AuthorizationRefusedError("original comparison withheld");
        if (source.status !== "ready") throw new BranchRefusedError("branch_base_mismatch");
        const run = await recordedPreviewStep(
          this.client,
          input,
          context.principalId,
          input.originalRunId,
        );
        if (
          run.declaration.previousRunId !== undefined ||
          run.control.from !== source.cut.stateRevision ||
          run.preview.from !== source.previewRevision
        )
          throw new BranchRefusedError("branch_base_mismatch");
        const { scope, previewTimelineId, controlTimelineId, changesetId } = input;
        const raw = await this.client.query(
          `SELECT canonical_bytes,changeset_hash FROM clockgrove.preview_comparison_intent($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.spaceId,
            context.worldMembershipId,
            previewTimelineId,
            controlTimelineId,
            changesetId,
          ],
        );
        const row = raw.rows[0] as
          | { canonical_bytes: Uint8Array; changeset_hash: string }
          | undefined;
        const changeset =
          row && storedPreviewChangeset(row.canonical_bytes, changesetId, row.changeset_hash);
        if (!row || !changeset) throw new BranchRefusedError("branch_base_mismatch");
        return {
          cut: source.preview,
          control: source.control,
          run,
          changeset,
          originalHash: row.changeset_hash,
        };
      },
      () => "served",
    );
  }

  private async pair(input: PairInput, context: TrustedExecutionContext, material = false) {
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
      public_evidence: boolean;
      operator_evidence: boolean;
      without_changeset: boolean;
    }[];
    if (access.length !== 2)
      throw new AuthorizationRefusedError("authorized sibling forks required");
    if (previewTimelineId === controlTimelineId)
      throw new BranchRefusedError("branch_base_mismatch");
    if (access.some((row) => !row.private_evidence || (material && !row.public_evidence)))
      return { label: "consequence", status: "withheld" } as const;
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
      `SELECT a->>'manifestHash' AS cut, a->>'changesetHash' AS changeset_hash, a->>'status' AS status, a->>'branchStatus' AS branch_status,
        ARRAY(SELECT jsonb_build_array(c#>>'{receipt,result,projectionDelta,fromRevision}',
          c#>>'{receipt,result,projectionDelta,toRevision}',c#>>'{receipt,status}',c#>>'{receipt,result,events,-1,partitionSequence}')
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
          changeset_hash: string;
          status: string;
          branch_status: string;
          revisions: [string, string, string, string | null][];
        }
      | undefined;
    if (!plan) return unavailable;
    if (plan.branch_status === "applying") throw new BranchRefusedError("branch_apply_pending");
    if (plan.branch_status === "apply_failed") throw new BranchRefusedError("branch_apply_failed");
    if (plan.branch_status !== "ready" || plan.status !== "ready") return unavailable;
    if (plan.cut !== preview.manifestHash) throw new BranchRefusedError("branch_base_mismatch");
    let previewRevision = cut.stateRevision;
    let applicationSequence = cut.headSequence;
    for (const [from, to, status, sequence] of plan.revisions) {
      if (status !== "committed" || from !== previewRevision || typeof to !== "string")
        return unavailable;
      previewRevision = to;
      if (sequence !== null) applicationSequence = sequence;
    }

    return {
      status: "ready",
      cut,
      preview,
      control,
      previewRevision,
      applicationSequence,
      changesetHash: plan.changeset_hash,
      operatorEvidence: access.every((row) => row.operator_evidence),
    } as const;
  }

  private async compare(
    input: Input,
    context: TrustedExecutionContext,
  ): Promise<PreviewDecisionComparison> {
    const prepared = await this.pair(input, context, input.section !== "first-decision");
    if (prepared.status !== "ready") return prepared;
    const compared = await this.compareSteps(input, context, prepared);
    return isExperimentalPreview(prepared.preview.manifest.forkRequestId)
      ? { ...compared, mode: "experimental" }
      : compared;
  }

  private async compareSteps(
    input: Input,
    context: TrustedExecutionContext,
    prepared: Extract<
      Awaited<ReturnType<PostgreSqlPreviewComparison["pair"]>>,
      { status: "ready" }
    >,
  ): Promise<PreviewDecisionComparison> {
    const { scope, controlTimelineId, previewTimelineId } = input;
    const { cut, control, preview, previewRevision } = prepared;
    const run =
      input.runId === undefined
        ? undefined
        : await recordedPreviewStep(this.client, input, context.principalId, input.runId);
    if (
      run &&
      (run.control.id !== input.controlCommandId ||
        run.preview.id !== input.previewCommandId ||
        run.through !== input.through)
    )
      return unavailable;
    const left = await this.step(
      input,
      controlTimelineId,
      input.controlCommandId,
      run?.control.from ?? cut.stateRevision,
    );
    const right = await this.step(
      input,
      previewTimelineId,
      input.previewCommandId,
      run?.preview.from ?? previewRevision,
    );
    if (!left || !right) return unavailable;
    if (canonicalSerialize(left.bounds) !== canonicalSerialize(right.bounds))
      throw new BranchRefusedError("branch_base_mismatch");
    const physical = input.section === "partition-metrics" || input.section === "physical-diff";
    let controlStart = cut.headSequence;
    let previewStart = cut.headSequence;
    if (
      run?.previousRunId !== undefined &&
      (input.section === "causal-events" ||
        (physical && (left.sequence === null || right.sequence === null)))
    ) {
      const start = await linkedIntervalStart(this.client, input, context.principalId, run, {
        control: { from: cut.stateRevision, sequence: cut.headSequence },
        preview: { from: previewRevision, sequence: prepared.applicationSequence },
      });
      if (!start) return unavailable;
      controlStart = start.control;
      previewStart = start.preview;
    }
    const controlEnd = left.sequence ?? controlStart;
    const previewEnd =
      right.sequence ??
      (run?.previousRunId === undefined ? prepared.applicationSequence : previewStart);
    if (input.section === "causal-events") {
      return compareCausalEvents(
        this.client,
        input,
        cut.partitionId,
        { start: controlStart, end: controlEnd },
        { start: previewStart, end: previewEnd },
      );
    }
    if (input.section === "actor-cognition") {
      return compareActorCognition(this.client, input, cut, left, right);
    }
    if (input.section === "execution-evidence") {
      const controlDraws = recordedWindowDraws(left.advance.commandId, left.delta);
      const previewDraws = recordedWindowDraws(right.advance.commandId, right.delta);
      const dispatchIntents = () => {
        if (!prepared.operatorEvidence) return { status: "withheld" } as const;
        const control = recordedDispatchIntents(left.advance.commandId, left.delta);
        const preview = recordedDispatchIntents(right.advance.commandId, right.delta);
        return control || preview
          ? ({ status: "recorded", control, preview } as const)
          : ({ status: "unavailable" } as const);
      };
      const streams = control.manifest.randomState.find(
        (row) => row.partitionId === cut.partitionId,
      )?.streams;
      return {
        section: input.section,
        label: "consequence",
        status: "recorded",
        through: input.through,
        control: recordedExecutionWork(
          left.advance.commandId,
          left.advance.value.eventCount,
          left.delta,
        ),
        preview: recordedExecutionWork(
          right.advance.commandId,
          right.advance.value.eventCount,
          right.delta,
        ),
        forkRandomness: streams
          ? {
              namedStreams: streams.length,
              previousDraws: streams
                .reduce((sum, stream) => sum + BigInt(stream.draws), 0n)
                .toString(),
            }
          : null,
        windowRandomDraws:
          controlDraws === null && previewDraws === null
            ? null
            : { control: controlDraws, preview: previewDraws },
        dispatchIntents: dispatchIntents(),
        ...(await recordedPairedExecution(
          this.client,
          scope,
          [controlTimelineId, previewTimelineId],
          input.runId === undefined
            ? undefined
            : pairedPreviewRunKey({ ...input, runId: input.runId }, context.principalId),
          run?.declaration.fixtureTurn !== undefined,
          prepared.operatorEvidence,
        )),
        authoringPreparation: { status: prepared.operatorEvidence ? "unavailable" : "withheld" },
      };
    }
    if (input.section === "intent") {
      const source = await this.client.query(
        `SELECT canonical_bytes,changeset_hash FROM clockgrove.preview_comparison_intent($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.spaceId,
          context.worldMembershipId,
          previewTimelineId,
          controlTimelineId,
          input.changesetId,
        ],
      );
      const row = source.rows[0] as { canonical_bytes: Buffer; changeset_hash: string } | undefined;
      if (!row) return unavailable;
      const intent = storedPreviewIntent(
        row.canonical_bytes,
        input.changesetId,
        row.changeset_hash,
      );
      return intent ? { section: "intent", status: "ready", ...intent } : unavailable;
    }
    if (input.section === "partition-metrics" || input.section === "physical-diff") {
      const controlState = await this.materialState(
        input,
        controlTimelineId,
        cut.partitionId,
        left.advance.value,
        context,
        control.manifestHash,
        controlEnd,
      );
      const previewState = await this.materialState(
        input,
        previewTimelineId,
        cut.partitionId,
        right.advance.value,
        context,
        preview.manifestHash,
        previewEnd,
      );
      if (!controlState || !previewState) return unavailable;
      if (input.section === "physical-diff") {
        const installed = await pinnedPhysicalRules(this.client, control.manifest);
        const records = (state: typeof controlState, fork: typeof control, end: string) =>
          publicPhysicalRecords(this.client, state, fork.manifest, cut, end, installed);
        return physicalComparisonPage(
          input,
          await records(controlState, control, controlEnd),
          await records(previewState, preview, previewEnd),
        );
      }
      const controlMetrics = previewPartitionMetrics(controlState, input.resourceHolderId);
      const previewMetrics = previewPartitionMetrics(previewState, input.resourceHolderId);
      return {
        label: "consequence",
        section: input.section,
        status:
          canonicalSerialize(controlMetrics) === canonicalSerialize(previewMetrics)
            ? "unchanged"
            : "changed",
        through: input.through,
        control: controlMetrics,
        preview: previewMetrics,
      } satisfies ComparedPartitionMetrics;
    }
    const decisions = (step: typeof left, fork: typeof control) => {
      const commandId = step.advance.commandId;
      const traces = recordedWhyTraces(
        commandId,
        retainedTraces(commandId, { projectionDelta: step.delta }),
      );
      if (traces.status !== "available") return;
      return {
        fork,
        advance: step.advance,
        ceiling: context.privacyCeiling,
        why: { ...step.scope, commandId, receiptStatus: "committed" as const, traces },
      };
    };
    const controlRun = decisions(left, control);
    const previewRun = decisions(right, preview);
    if (!controlRun || !previewRun) return unavailable;
    return compareRecordedPreviewDecisionStep(
      scope,
      input.actorId,
      BigInt(input.through),
      controlRun,
      previewRun,
    );
  }

  /** Two primary-key reads, each restricted to the state named by its completed receipt. */
  private async materialState(
    input: Input,
    timelineId: TimelineId,
    partitionId: ForkManifest["partitionHeads"][number]["partitionId"],
    receipt: Extract<WorldCommandResult["value"], { status: "committed" }>,
    context: TrustedExecutionContext,
    manifestHash: string,
    sequence: string | null,
  ) {
    const { scope } = input;
    const result = await this.client.query(
      `SELECT document_version AS "documentVersion",document_hash AS "documentHash",state_hash AS "stateHash",
        CASE WHEN octet_length(document::text)+octet_length(world.rows::text)<=$8 THEN document END AS document,
        CASE WHEN octet_length(document::text)+octet_length(world.rows::text)<=$8 THEN world.rows END AS rows
      FROM clockgrove.partition_states
      CROSS JOIN LATERAL (SELECT clockgrove.read_partition_rows(tenant_id,timeline_id,partition_id) AS rows) world
      WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id=$4
        AND space_id=$5 AND revision=$6 AND simulation_time=$7 AND state_hash=$9`,
      [
        scope.tenantId,
        scope.worldId,
        timelineId,
        partitionId,
        scope.spaceId,
        receipt.revision,
        receipt.simulationTime,
        PREVIEW_METRICS_LIMITS.documentBytes,
        receipt.stateHash,
      ],
    );
    const row = result.rows[0] as
      | (Pick<
          EncodedPartitionState,
          "documentVersion" | "documentHash" | "stateHash" | "document"
        > & {
          readonly rows: unknown;
        })
      | undefined;
    if (!row) {
      if (sequence === null) return;
      const state = await this.replay?.(
        context,
        { ...scope, partitionId, timelineId },
        manifestHash,
        BigInt(sequence),
      );
      if (!state) return;
      if (
        !worldStateHashMatches(state, receipt.stateHash) ||
        state.revision.toString() !== receipt.revision ||
        state.simulationTime.toString() !== receipt.simulationTime
      )
        throw new BranchRefusedError("branch_base_mismatch");
      return state;
    }
    if (!row.document) throw new BranchRefusedError("compare_too_large");
    const { state } = decodeStoredPartitionDocument({
      ...row,
      rows: decodeStateRows(row.rows),
      revision: BigInt(receipt.revision),
      simulationTime: BigInt(receipt.simulationTime),
    });
    if (
      state.tenantId !== scope.tenantId ||
      state.worldId !== scope.worldId ||
      state.timelineId !== timelineId
    )
      throw new BranchRefusedError("branch_base_mismatch");
    return state;
  }

  private async step(input: Input, timelineId: TimelineId, commandId: CommandId, from: string) {
    const scope = { ...input.scope, timelineId };
    const { rows } = await this.client.query(
      `SELECT (SELECT e.result->'value' FROM clockgrove.command_receipts e WHERE e.tenant_id=r.tenant_id AND e.command_id='trusted:preview-settlement:'||r.command_id AND e.status='committed') AS endpoint, command_bytes, request_hash, result->'value' AS value, COALESCE(result#>>'{events,-1,partitionSequence}',result#>>'{projectionDelta,previewCoveredSequence}') AS sequence, CASE WHEN $6 AND (NOT $7 OR octet_length((result->'projectionDelta')::text)<=$8) THEN result->'projectionDelta' END AS delta,
       ($7 AND octet_length((result->'projectionDelta')::text)>$8) AS too_large
       FROM clockgrove.command_receipts r WHERE tenant_id=$1 AND command_id=$2
       AND target_address->>'worldId'=$3 AND target_address->>'timelineId'=$4
       AND status='committed' AND COALESCE(result#>>'{projectionDelta,previewFromRevision}',result#>>'{projectionDelta,fromRevision}')=$5`,
      [
        scope.tenantId,
        commandId,
        scope.worldId,
        timelineId,
        from,
        input.section === "first-decision" ||
          input.section === "actor-cognition" ||
          input.section === "execution-evidence",
        input.section === "actor-cognition" || input.section === "execution-evidence",
        PREVIEW_METRICS_LIMITS.documentBytes,
      ],
    );
    const row = rows[0] as
      | {
          endpoint: {
            revision: string;
            through: string;
            state_hash: string;
            sequence: string;
            eventCount: number;
          } | null;
          command_bytes: Uint8Array;
          request_hash: string;
          value: WorldCommandResult["value"];
          delta: unknown;
          too_large: boolean;
          sequence: string | null;
        }
      | undefined;
    if (!row) return;
    if (row.too_large) throw new BranchRefusedError("compare_too_large");
    if (row.request_hash !== "sha256:" + sha256Hex(row.command_bytes))
      throw new InspectionIntegrityError(commandId, "traces");
    const request = decodeCanonicalDocument(row.command_bytes) as {
      previewStep?: unknown;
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
    if (request.previewStep && !row.endpoint) return;
    if (row.endpoint && row.endpoint.through !== input.through) return;
    return {
      scope,
      delta: row.delta,
      sequence: row.endpoint?.sequence ?? row.sequence,
      bounds: command.payload,
      advance: {
        commandId,
        outcome: "committed" as const,
        value: {
          ...row.value,
          revision: row.endpoint?.revision ?? row.value.revision,
          eventCount: row.endpoint?.eventCount ?? row.value.eventCount,
          stateHash: row.endpoint?.state_hash ?? row.value.stateHash,
        },
      },
    };
  }
}

function comparisonAccess(
  input: Input,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess & { entryId: string } {
  const { section, ...legacy } = input;
  // One bounded identity for this precise request; private actor and command IDs stay out of the audit.
  return {
    ...input.scope,
    subject: "preview-comparison",
    entryId: sha256Hex(canonicalBytes(section === "first-decision" ? legacy : input)),
    decision,
    reasonCode,
  };
}
