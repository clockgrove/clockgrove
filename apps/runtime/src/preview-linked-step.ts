import {
  BranchRefusedError,
  decodeCanonicalDocument,
  type PreviewRunFence,
  pairedPreviewFence,
  pairedPreviewRunKey,
  previewStepCommandId,
  type RecordedPairedAdvance,
} from "@clockgrove/application";
import type {
  CommandEnvelope,
  PairedPreviewAdvanceRequest,
  PrincipalId,
} from "@clockgrove/contracts";
import { canonicalSerialize, sha256Hex } from "@clockgrove/kernel";
import { type PostgreSqlClient, previewRunControlId } from "@clockgrove/persistence";

type Identity = Pick<
  PairedPreviewAdvanceRequest,
  "scope" | "changesetId" | "controlTimelineId" | "previewTimelineId"
>;
type Advance = CommandEnvelope<
  string,
  { targetTime: bigint; maxInputs: number; maxEvents: number }
>;

function conflict(): never {
  throw new BranchRefusedError("branch_run_conflict");
}

interface RunRow {
  command_bytes: Uint8Array;
  request_hash: string;
  run_key: string;
  declaration_hash: string;
}

interface StepRow {
  command_bytes: Uint8Array;
  request_hash: string;
  id: string;
  from_revision: string;
  revision: string;
  through: string;
  state_hash: string;
  sequence: string | null;
  endpoint: { revision: string; through: string; state_hash: string; sequence: string } | null;
}

function verifiedBytes(row: Pick<RunRow, "command_bytes" | "request_hash">) {
  if (row.request_hash !== "sha256:" + sha256Hex(row.command_bytes)) conflict();
  return decodeCanonicalDocument(row.command_bytes);
}

/** Look up the original prepare and both committed physical advances under the current
 * authorized parent context. A run name or a single physical receipt never establishes a cut. */
export async function recordedPreviewStep(
  client: PostgreSqlClient,
  input: Identity,
  principal: PrincipalId,
  runId: string,
) {
  const { scope, previewTimelineId, controlTimelineId } = input;
  const runKey = pairedPreviewRunKey({ ...input, runId }, principal);
  const controlId = previewRunControlId(runKey, 0);
  const declaration = await client.query(
    `SELECT command_bytes,request_hash,result#>>'{value,runKey}' AS run_key,
      result#>>'{value,declarationHash}' AS declaration_hash FROM clockgrove.command_receipts
     WHERE tenant_id=$1 AND command_id=$2 AND status='committed' AND attribution->>'principalId'=$3
       AND target_address->>'worldId'=$4 AND target_address->>'timelineId'=$5`,
    [scope.tenantId, controlId, principal, scope.worldId, previewTimelineId],
  );
  const row = declaration.rows[0] as RunRow | undefined;
  if (!row) conflict();
  const registration = verifiedBytes(row) as CommandEnvelope<string, RecordedPairedAdvance>;
  const prior = registration.payload;
  if (
    registration.commandId !== controlId ||
    registration.type !== "preview.run.prepare" ||
    prior.action !== "prepare" ||
    prior.runId !== runId ||
    prior.changesetId !== input.changesetId ||
    prior.previewTimelineId !== previewTimelineId ||
    prior.controlTimelineId !== controlTimelineId ||
    canonicalSerialize(prior.scope) !== canonicalSerialize(scope)
  )
    conflict();
  const fence = pairedPreviewFence(prior, principal);
  if (row.run_key !== fence.runKey || row.declaration_hash !== fence.declarationHash) conflict();

  const ids = [controlTimelineId, previewTimelineId].map((timeline) =>
    previewStepCommandId(fence, timeline),
  );
  const stored = await client.query(
    `SELECT (SELECT e.result->'value' FROM clockgrove.command_receipts e WHERE e.tenant_id=r.tenant_id AND e.command_id='trusted:preview-settlement:'||r.command_id AND e.status='committed') AS endpoint, command_bytes,request_hash,command_id AS id,COALESCE(result#>>'{projectionDelta,previewFromRevision}',result#>>'{projectionDelta,fromRevision}') AS from_revision,
       result#>>'{value,revision}' AS revision,result#>>'{value,simulationTime}' AS through,result#>>'{value,stateHash}' AS state_hash,
       COALESCE(result#>>'{events,-1,partitionSequence}',result#>>'{projectionDelta,previewCoveredSequence}') AS sequence
     FROM clockgrove.command_receipts r WHERE tenant_id=$1 AND command_id=ANY($2::text[])
       AND attribution->>'principalId'=$3 AND status='committed' AND routed_space_id=$4
       AND result#>>'{value,status}'='committed' AND result#>>'{value,complete}'='true'
       AND result#>>'{projectionDelta,toRevision}'=result#>>'{value,revision}'`,
    [scope.tenantId, ids, principal, scope.spaceId],
  );
  const steps = stored.rows as StepRow[];
  const read = (timelineId: typeof previewTimelineId) => {
    const id = previewStepCommandId(fence, timelineId);
    const step = steps.find((step) => step.id === id);
    if (!step) conflict();
    const request = verifiedBytes(step) as {
      scope: Identity["scope"];
      command: Advance;
      principalId: string;
      previewStep?: PreviewRunFence;
    };
    const command = request.command;
    if (
      request.principalId !== principal ||
      canonicalSerialize(request.scope) !== canonicalSerialize({ ...scope, timelineId }) ||
      request.previewStep?.runKey !== fence.runKey ||
      request.previewStep.declarationHash !== fence.declarationHash ||
      command.commandId !== id ||
      command.type !== "world.advance" ||
      command.target.timelineId !== timelineId ||
      command.expected.partitionRevision?.toString() !== step.from_revision ||
      command.payload.targetTime.toString() !== step.through ||
      command.payload.maxEvents !== prior.maxEvents ||
      command.payload.maxInputs !== prior.maxInputs
    )
      conflict();
    if (!step.endpoint || step.endpoint.through !== step.through) conflict();
    return {
      id,
      revision: step.endpoint.revision,
      from: step.from_revision,
      through: step.through,
      stateHash: step.endpoint.state_hash,
      sequence: step.endpoint.sequence,
    };
  };
  const control = read(controlTimelineId);
  const preview = read(previewTimelineId);
  if (control.through !== preview.through) conflict();
  return {
    control,
    preview,
    through: control.through,
    previousRunId: prior.previousRunId,
    declaration: prior,
    linked: prior.previousRunId !== undefined,
  };
}

type RecordedStep = Awaited<ReturnType<typeof recordedPreviewStep>>;

/** The immediate predecessor records each side's locked partition position. */
export async function linkedIntervalStart(
  client: PostgreSqlClient,
  input: Identity,
  principal: PrincipalId,
  run: RecordedStep,
  origin: {
    control: { from: string; sequence: string };
    preview: { from: string; sequence: string };
  },
) {
  if (run.previousRunId === undefined) {
    if (run.control.from !== origin.control.from || run.preview.from !== origin.preview.from)
      return;
    return { control: origin.control.sequence, preview: origin.preview.sequence };
  }
  const prior = await recordedPreviewStep(client, input, principal, run.previousRunId);
  if (
    prior.control.revision !== run.control.from ||
    prior.preview.revision !== run.preview.from ||
    BigInt(prior.through) > BigInt(run.through) ||
    prior.control.sequence === null ||
    prior.preview.sequence === null
  )
    return;
  return { control: prior.control.sequence, preview: prior.preview.sequence };
}

/** Each unfinished side must still be at its recorded predecessor. A completed side of this
 * very request may be read again after later work. The ordinary command retains its revision fence. */
export async function checkLinkedHeads(
  client: PostgreSqlClient,
  input: PairedPreviewAdvanceRequest,
  principal: PrincipalId,
  prior: Awaited<ReturnType<typeof recordedPreviewStep>>,
  partition: string,
) {
  const fence = pairedPreviewFence(input, principal);
  if (input.action === "prepare") {
    // An already-admitted declaration can always repeat the original prepare. The
    // lifecycle owner checks the complete declaration hash again before returning it.
    const existing = await client.query(
      "SELECT 1 FROM clockgrove.command_receipts WHERE tenant_id=$1 AND command_id=$2 AND attribution->>'principalId'=$3 AND status='committed'",
      [input.scope.tenantId, previewRunControlId(fence.runKey, 0), principal],
    );
    if (existing.rows.length) return;
  }
  const sides = [input.controlTimelineId, input.previewTimelineId];
  const check = await client.query(
    `SELECT p.timeline_id FROM unnest($4::text[],$5::text[],$6::text[],$9::text[]) AS expected(timeline,revision,id,state_hash)
     JOIN clockgrove.partition_states p ON p.tenant_id=$1 AND p.world_id=$2 AND p.partition_id=$3 AND p.timeline_id=expected.timeline
     WHERE p.space_id=$7 AND ((p.revision,p.simulation_time,p.state_hash)=(expected.revision::bigint,$10::bigint,expected.state_hash) OR EXISTS (
       SELECT 1 FROM clockgrove.command_receipts r WHERE r.tenant_id=p.tenant_id AND r.command_id=expected.id
       AND r.attribution->>'principalId'=$8 AND r.status IN ('committed','rejected')))`,
    [
      input.scope.tenantId,
      input.scope.worldId,
      partition,
      sides,
      [prior.control.revision, prior.preview.revision],
      sides.map((id) => previewStepCommandId(fence, id)),
      input.scope.spaceId,
      principal,
      [prior.control.stateHash, prior.preview.stateHash],
      prior.through,
    ],
  );
  if (check.rows.length !== 2) conflict();
}
