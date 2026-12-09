import {
  AuthorizationRefusedError,
  allowDecision,
  BranchRefusedError,
  callerDecisionInputs,
  canonicalBytes,
  type JournalExecuteRequest,
  type PreviewRunFence,
  previewStepCommandId,
  type RecordedFixtureTurn,
  type RuntimeAuthorizationContext,
  recordedFixtureTurn,
  TRUSTED_COMMAND_ISSUED_AT,
} from "@clockgrove/application";
import {
  type CommandEnvelope,
  type CommandId,
  decodeOpaqueId,
  type PairedPreviewAdvanceRequest,
  type PreviewMaterialTarget,
  type PreviewRunControlState,
  type TimelineId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { executeJournalStatement } from "./postgres-journal.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import type { WorldOwnerRoute } from "./postgres-world-owner.js";
import { sha256Hex } from "./r2-bucket.js";

interface ControlRecord extends PreviewRunFence {
  readonly fixtureTurn?: RecordedFixtureTurn;
  readonly fixtureOpening?: {
    controlRevision: string;
    previewRevision: string;
    simulationTime: string;
  };
  readonly parentTimelineId: TimelineId;
  readonly previewTimelineId: TimelineId;
  readonly controlTimelineId: TimelineId;
  readonly controlVersion: number;
  readonly state: PreviewRunControlState;
  readonly action: "prepare" | "pause" | "resume" | "cancel";
  readonly commandId: CommandId;
}

/** A control and a physical commit serialize on the same transaction lock. The indexed range visits one latest receipt. */
async function lockCurrent(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  fence: PreviewRunFence,
) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    "preview-run:" + fence.runKey,
  ]);
  const prefix = "trusted:preview-control:" + fence.runKey + ":";
  const result = await client.query(
    `SELECT result->'value' AS value FROM clockgrove.command_receipts
    WHERE tenant_id=$1 AND command_id BETWEEN $2 AND $3 AND attribution->>'principalId'=$4
      AND status='committed' ORDER BY command_id DESC LIMIT 1`,
    [
      authorization.tenantId,
      prefix + "0".repeat(16),
      prefix + "9".repeat(16),
      authorization.principalId,
    ],
  );
  const existing = (result.rows[0] as { value: ControlRecord } | undefined)?.value;
  if (
    existing &&
    (existing.runKey !== fence.runKey || existing.declarationHash !== fence.declarationHash)
  )
    throw new BranchRefusedError("branch_run_conflict");
  return existing;
}

export function previewRunControlId(runKey: string, version: number) {
  return decodeOpaqueId(
    "trusted:preview-control:" + runKey + ":" + String(version).padStart(16, "0"),
    "CommandId",
  );
}

async function readRunReceipt<T = ControlRecord>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  id: CommandId,
) {
  const receipt = await client.query(
    "SELECT result->'value' AS value FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2 AND attribution->>'principalId'=$3 AND status='committed'",
    [authorization.tenantId, id, authorization.principalId],
  );
  return (receipt.rows[0] as { value: T } | undefined)?.value;
}

export async function assertPreviewRunActive(
  client: PostgreSqlClient,
  request: JournalExecuteRequest,
  fence: PreviewRunFence,
) {
  const prior = await lockCurrent(client, request.authorization, fence);
  const target = request.command.target;
  if (
    !prior ||
    (target.timelineId !== prior.previewTimelineId &&
      target.timelineId !== prior.controlTimelineId) ||
    request.command.commandId !== previewStepCommandId(fence, target.timelineId)
  )
    throw new BranchRefusedError("branch_run_conflict");
  const access = await client.query(
    `SELECT 1 FROM clockgrove.preview_comparison_access($1,$2,$3,$4,$5,$6)
    WHERE clockgrove.physical_branch_member($1,$2,$6,$4,$7)->'grants' ? 'runtime:world-command'`,
    [
      target.tenantId,
      target.worldId,
      prior.parentTimelineId,
      request.route?.spaceId,
      request.command.attribution.worldMembershipId,
      target.timelineId,
      request.authorization.principalId,
    ],
  );
  if (access.rows.length !== 1)
    throw new AuthorizationRefusedError("current preview participant required");
  if (prior.state === "paused") throw new BranchRefusedError("branch_run_paused");
  if (prior.state === "cancelled") throw new BranchRefusedError("branch_run_cancelled");
}

export function controlPreviewRun(
  client: PostgreSqlClient,
  input: PairedPreviewAdvanceRequest,
  parent: TrustedExecutionContext,
  route: WorldOwnerRoute,
  fence: PreviewRunFence,
  opening?: ControlRecord["fixtureOpening"],
) {
  if (!parent.worldMembershipId)
    throw new AuthorizationRefusedError("current preview membership required");
  const { action, expectedControlVersion, scope, previewTimelineId, controlTimelineId } = input;
  return withClientTransaction(client, { authorization: parent }, async () => {
    const prior = await lockCurrent(client, parent, fence);
    await authorizePair(client, input, parent);
    const control = action === "advance" ? "prepare" : action;
    if (control === "prepare" && prior) {
      if (action === "advance" && prior.state === "paused")
        throw new BranchRefusedError("branch_run_paused");
      if (action === "advance" && prior.state === "cancelled")
        throw new BranchRefusedError("branch_run_cancelled");
      if (action === "prepare" && prior.controlVersion > 0) {
        const original = await readRunReceipt(client, parent, previewRunControlId(fence.runKey, 0));
        if (!original) throw new BranchRefusedError("branch_run_conflict");
        return original;
      }
      return prior;
    }
    const version = control === "prepare" ? 0 : expectedControlVersion! + 1;
    const id = previewRunControlId(fence.runKey, version);
    if (control !== "prepare") {
      if (!prior) throw new BranchRefusedError("branch_run_conflict");
      if (prior.controlVersion >= version) {
        const original = await readRunReceipt(client, parent, id);
        if (original?.action === control && original.declarationHash === fence.declarationHash)
          return original;
        throw new BranchRefusedError("branch_run_conflict");
      }
      if (
        prior.controlVersion !== expectedControlVersion ||
        prior.state === "cancelled" ||
        (control === "pause" && prior.state !== "ready") ||
        (control === "resume" && prior.state !== "paused")
      )
        throw new BranchRefusedError("branch_run_conflict");
      const finished = await client.query(
        `SELECT command_id FROM clockgrove.command_receipts WHERE tenant_id=$1
          AND command_id=ANY($2::text[]) AND status IN ('committed','rejected')`,
        [
          scope.tenantId,
          [
            previewStepCommandId(fence, controlTimelineId),
            previewStepCommandId(fence, previewTimelineId),
          ],
        ],
      );
      if (input.fixtureTurn) {
        const settled = await client.query(
          `SELECT count(*)=2 AND bool_or(preview_fixture_admission='preview_model_budget_exhausted') AS exhausted
          FROM clockgrove.conversation_turn_fibers WHERE tenant_id=$1 AND session_id=ANY($2::text[]) AND message_id=$3
            AND preview_fixture_run_key=$4 AND phase='completed'`,
          [
            scope.tenantId,
            [input.fixtureTurn.controlSessionId, input.fixtureTurn.previewSessionId],
            "preview-fixture:" + fence.runKey,
            fence.runKey,
          ],
        );
        if ((settled.rows[0] as { exhausted: boolean }).exhausted)
          throw new BranchRefusedError("branch_run_complete");
      }
      if (finished.rows.length === 2) throw new BranchRefusedError("branch_run_complete");
    }
    const state = control === "pause" ? "paused" : control === "cancel" ? "cancelled" : "ready";
    const fixtureTurn = input.fixtureTurn
      ? { fixtureTurn: recordedFixtureTurn(input.fixtureTurn) }
      : {};
    const fixtureOpening = prior?.fixtureOpening ?? opening;
    if (input.fixtureTurn && !fixtureOpening) throw new BranchRefusedError("branch_run_conflict");
    const record: ControlRecord = {
      ...fixtureTurn,
      ...(input.fixtureTurn && fixtureOpening ? { fixtureOpening } : {}),
      ...fence,
      parentTimelineId: scope.timelineId,
      previewTimelineId,
      controlTimelineId,
      controlVersion: version,
      state,
      action: control,
      commandId: id,
    };
    await appendRunReceipt(
      client,
      input,
      parent,
      route,
      id,
      control,
      { ...input, ...fixtureTurn, action: control },
      record,
    );
    return record;
  });
}

async function authorizePair(
  client: PostgreSqlClient,
  input: PairedPreviewAdvanceRequest,
  parent: TrustedExecutionContext,
) {
  const { scope, previewTimelineId, controlTimelineId } = input;
  const access = await client.query(
    `SELECT child FROM unnest($6::text[]) child
       CROSS JOIN LATERAL clockgrove.preview_comparison_access($1,$2,$3,$4,$5,child) a
       WHERE a.private_evidence AND clockgrove.physical_branch_member($1,$2,child,$4,$7)->'grants' ? 'runtime:world-command'`,
    [
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.spaceId,
      parent.worldMembershipId,
      [previewTimelineId, controlTimelineId],
      parent.principalId,
    ],
  );
  if (access.rows.length !== 2)
    throw new AuthorizationRefusedError("current pair membership required");
}

async function appendRunReceipt(
  client: PostgreSqlClient,
  input: PairedPreviewAdvanceRequest,
  parent: TrustedExecutionContext,
  route: WorldOwnerRoute,
  id: CommandId,
  action: string,
  payload: unknown,
  record: unknown,
) {
  const { scope, previewTimelineId } = input;
  const worldMembershipId = parent.worldMembershipId;
  if (!worldMembershipId)
    throw new AuthorizationRefusedError("current preview membership required");
  const attribution = {
    principalId: parent.principalId,
    worldMembershipId,
    effectiveActorId: parent.principalId,
    causalRootActionId: decodeOpaqueId("action:" + id, "ActionId"),
  };
  const context = {
    version: 1 as const,
    correlationId: decodeOpaqueId(id, "CorrelationId"),
    requestId: id,
  };
  const command: CommandEnvelope<string, unknown> = {
    schemaVersion: 1,
    commandId: id,
    type: "preview.run." + action,
    target: {
      version: 1,
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: previewTimelineId,
      kind: "world",
      id: scope.worldId,
    },
    expected: {},
    issuedAt: TRUSTED_COMMAND_ISSUED_AT,
    context,
    attribution,
    payload,
  };
  await executeJournalStatement(client, {
    authorization: parent,
    command,
    commandBytes: canonicalBytes(command),
    route,
    authorityDecision: allowDecision({
      ...scope,
      timelineId: previewTimelineId,
      commandId: id,
      attribution,
      inputs: {
        principalId: parent.principalId,
        worldMembershipId,
        grants: parent.grants,
        roles: parent.roles,
        privacyCeiling: parent.privacyCeiling,
        ...callerDecisionInputs(parent),
      },
    }),
    events: [],
    dispatches: [],
    stableResult: record,
    projectionDelta: null,
  });
}

/** Pins a bounded lookup before either sibling spends a command. Recovery reads the same
 * target even when a sibling has already advanced, the clock has moved or a submission races. */
export function previewMaterialTarget(
  client: PostgreSqlClient,
  input: PairedPreviewAdvanceRequest,
  parent: TrustedExecutionContext,
  route: WorldOwnerRoute,
  fence: PreviewRunFence,
  proposal?: PreviewMaterialTarget,
): Promise<PreviewMaterialTarget | null> {
  return withClientTransaction(client, { authorization: parent }, async () => {
    const lifecycle = await lockCurrent(client, parent, fence);
    if (
      !lifecycle ||
      lifecycle.previewTimelineId !== input.previewTimelineId ||
      lifecycle.controlTimelineId !== input.controlTimelineId
    )
      throw new BranchRefusedError("branch_run_conflict");
    if (lifecycle.state !== "ready")
      throw new BranchRefusedError(
        lifecycle.state === "paused" ? "branch_run_paused" : "branch_run_cancelled",
      );
    await authorizePair(client, input, parent);
    const id = decodeOpaqueId("trusted:preview-target:" + fence.runKey, "CommandId");
    const prior = await readRunReceipt<PreviewMaterialTarget>(client, parent, id);
    if (prior || !proposal) return prior ?? null;
    await appendRunReceipt(
      client,
      input,
      parent,
      route,
      id,
      "target",
      { ...fence, ...proposal },
      proposal,
    );
    return proposal;
  });
}

/** Records the settled physical cuts after the ordinary rule pipeline has drained. */
export async function settlePreviewRun(
  client: PostgreSqlClient,
  input: PairedPreviewAdvanceRequest,
  parent: TrustedExecutionContext,
  route: WorldOwnerRoute,
  fence: PreviewRunFence,
  executionEnabled = true,
) {
  await withClientTransaction(client, { authorization: parent }, async () => {
    await lockCurrent(client, parent, fence);
    await authorizePair(client, input, parent);
    for (const timeline of [input.controlTimelineId, input.previewTimelineId]) {
      const step = previewStepCommandId(fence, timeline);
      const id = decodeOpaqueId("trusted:preview-settlement:" + step, "CommandId");
      if (await readRunReceipt(client, parent, id)) continue;
      const result = await client.query(
        `WITH RECURSIVE causes(id) AS (
           SELECT DISTINCT command_id FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND (command_id=$5 OR command_id LIKE $6 OR command_id IN (SELECT jsonb_array_elements_text(coalesce(result#>'{projectionDelta,previewRootCommands}','[]'::jsonb)) FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$5)) UNION SELECT f.command_id FROM clockgrove.rule_firings f JOIN causes c ON f.trigger_command_id=c.id
           WHERE f.tenant_id=$1 AND f.world_id=$2 AND f.timeline_id=$3 AND f.command_id IS NOT NULL
         ) SELECT revision::text, simulation_time::text AS through, state_hash,
          covered_head_sequence::text AS sequence,
          (SELECT count(*)::integer FROM clockgrove.events e JOIN causes c ON c.id=e.command_id
           WHERE e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3) AS "eventCount"
          FROM clockgrove.partition_states
         WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4 FOR SHARE`,
        [
          input.scope.tenantId,
          input.scope.worldId,
          timeline,
          input.scope.spaceId,
          step,
          "preview-boundary:" + (await sha256Hex(canonicalBytes(step))) + ":%",
        ],
      );
      if (result.rows.length !== 1) throw new BranchRefusedError("branch_run_conflict");
      const unfinished = await client.query(
        `SELECT 1 FROM clockgrove.partition_states s
        JOIN clockgrove.timeline_partitions h USING (tenant_id,world_id,timeline_id,partition_id)
        LEFT JOIN clockgrove.rule_pass_cursors c USING (tenant_id,world_id,timeline_id,partition_id)
        WHERE s.tenant_id=$1 AND s.world_id=$2 AND s.timeline_id=$3 AND s.space_id=$4
          AND (h.head_sequence>coalesce(c.covered_sequence,s.fork_head_sequence,0)
            OR (c.carry ? 'held' AND s.continuation_command_id IS NULL)
            OR ($5 AND EXISTS (SELECT 1 FROM clockgrove.rule_firings f
              WHERE (f.tenant_id,f.world_id,f.timeline_id,f.partition_id)=(s.tenant_id,s.world_id,s.timeline_id,s.partition_id)
              AND f.disposition='pending')))`,
        [
          input.scope.tenantId,
          input.scope.worldId,
          timeline,
          input.scope.spaceId,
          executionEnabled,
        ],
      );
      if (unfinished.rows.length) throw new BranchRefusedError("branch_run_conflict");
      const endpoint = result.rows[0] as { revision: string; through: string };
      const unrelated = await client.query(
        `WITH RECURSIVE causes(id) AS (
           SELECT $5::text UNION
           SELECT f.command_id FROM clockgrove.rule_firings f JOIN causes c ON f.trigger_command_id=c.id
           WHERE f.tenant_id=$1 AND f.world_id=$2 AND f.timeline_id=$3 AND f.command_id IS NOT NULL
         ), opening AS (
           SELECT result#>>'{value,revision}' AS revision, result#>>'{value,simulationTime}' AS through
           FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$5 AND status='committed'
         ) SELECT 1 FROM opening o WHERE o.through<>$7 OR EXISTS (
           SELECT 1 FROM clockgrove.command_receipts r
           WHERE r.tenant_id=$1 AND r.target_address->>'worldId'=$2
           AND r.target_address->>'timelineId'=$3 AND r.routed_space_id=$4 AND r.status='committed'
           AND r.result#>>'{value,status}'='committed'
           AND (r.result#>>'{value,revision}')::bigint>o.revision::bigint
           AND (r.result#>>'{value,revision}')::bigint<=$6::bigint
           AND NOT EXISTS (SELECT 1 FROM causes c WHERE c.id=r.command_id)
         )`,
        [
          input.scope.tenantId,
          input.scope.worldId,
          timeline,
          input.scope.spaceId,
          step,
          endpoint.revision,
          endpoint.through,
        ],
      );
      if (unrelated.rows.length) throw new BranchRefusedError("branch_run_conflict");
      await appendRunReceipt(
        client,
        input,
        parent,
        route,
        id,
        "settle",
        { step, timeline },
        result.rows[0],
      );
    }
  });
}
