import type {
  BrowserScope,
  FirstPreviewDecisionChange,
  ObjectId,
  PairedFixtureTurn,
  PairedPreviewAdvanceRequest,
  PrincipalId,
  PrivacyCeiling,
  RecordedWhy,
  TenantId,
  WorldId,
} from "@clockgrove/contracts";
import { firstPreviewDecisionChange, summarizePreviewIntent } from "@clockgrove/domain";
import {
  canonicalBytes,
  canonicalSerialize,
  sha256Hex,
  simulationTimeMs,
} from "@clockgrove/kernel";
import { changesetApplicationDeclaration } from "./branch-changesets.js";
import { decodeCanonicalNode, encodeCanonicalNode } from "./canonical-node.js";
import { scheduleQueueHash } from "./partition-state.js";
import { BranchRefusedError, verifyForkManifest } from "./timeline-branches.js";
import type { ForkManifest, ForkResult, ForkScheduleHash } from "./timeline-forks.js";
import type { WorldCommandResult } from "./world-command.js";

/** Remove only the child ownership installed by readdressBranchDocument at this fork. */
function parentQueue(manifest: ForkManifest, schedule: ForkScheduleHash) {
  const { branchSchedulesHash, readSeed, ...original } = schedule;
  if (!readSeed) return original;
  const queue = decodeCanonicalNode(readSeed.schedules);
  if (!Array.isArray(queue) || scheduleQueueHash(queue) !== branchSchedulesHash)
    throw new BranchRefusedError("branch_base_mismatch");
  const parent = queue.map((item) => {
    if (item.timelineId !== manifest.branchTimelineId)
      throw new BranchRefusedError("branch_base_mismatch");
    return { ...item, timelineId: manifest.parentTimelineId };
  });
  if (scheduleQueueHash(parent) !== schedule.schedulesHash)
    throw new BranchRefusedError("branch_base_mismatch");
  return { ...original, readSeed: { ...readSeed, schedules: encodeCanonicalNode(parent) } };
}

function parentCut(manifest: ForkManifest) {
  const {
    branchTimelineId: _destination,
    forkRequestId: _request,
    partitionHeads,
    scheduleHashes,
    ...base
  } = manifest;
  return {
    ...base,
    partitionHeads: partitionHeads.map(({ branchStateHash: _destinationHash, ...head }) => head),
    scheduleHashes: scheduleHashes.map((schedule) => parentQueue(manifest, schedule)),
  };
}

/** This reserved fork request namespace is outside the single-fork request grammar. */
const pairPrefix = "preview-pair/";
const workflowPrefix = "authoring-pair/";
const experimentPrefix = "preview-experiment/";
export function isExperimentalPreview(requestId: string) {
  return requestId.startsWith(experimentPrefix);
}
export function previewPairForkRequestId(
  key: string,
  role: "preview" | "control",
  origin: boolean | "workflow" = false,
) {
  const prefix = origin === "workflow" ? workflowPrefix : origin ? experimentPrefix : pairPrefix;
  return `${prefix}${key}/${role}`;
}

type RecordedFork = Pick<ForkResult, "branchTimelineId" | "manifest" | "manifestHash">;

/** Private comparison input from the authorized fork/read paths. Neither manifest leaves the comparison. */
export function verifyPreviewControlCut(
  scope: { tenantId: TenantId; worldId: WorldId },
  preview: RecordedFork,
  control: RecordedFork,
): void {
  const compared = verifyForkManifest(preview, { ...scope, timelineId: preview.branchTimelineId });
  const unchanged = verifyForkManifest(control, { ...scope, timelineId: control.branchTimelineId });
  const prefixes = [pairPrefix, experimentPrefix, workflowPrefix];
  const prefix = prefixes.find(
    (p) => compared.forkRequestId.startsWith(p) || unchanged.forkRequestId.startsWith(p),
  );
  if (prefix) {
    const key = compared.forkRequestId.slice(prefix.length, -"/preview".length);
    if (
      !/^[0-9a-f]{64}$/u.test(key) ||
      compared.forkRequestId !== `${prefix}${key}/preview` ||
      unchanged.forkRequestId !== `${prefix}${key}/control`
    )
      throw new BranchRefusedError("branch_base_mismatch");
  }
  sameParentCut(compared, unchanged);
}

/** A new experiment has independent pair identities. Both sealed manifests must describe the same original world. */
export function verifyExperimentalForkBase(
  scope: { tenantId: TenantId; worldId: WorldId },
  original: RecordedFork,
  fresh: RecordedFork,
) {
  sameParentCut(
    verifyForkManifest(original, { ...scope, timelineId: original.branchTimelineId }),
    verifyForkManifest(fresh, { ...scope, timelineId: fresh.branchTimelineId }),
  );
}

function sameParentCut(compared: ForkManifest, unchanged: ForkManifest) {
  if (
    compared.branchTimelineId === unchanged.branchTimelineId ||
    canonicalSerialize(parentCut(compared)) !== canonicalSerialize(parentCut(unchanged))
  ) {
    throw new BranchRefusedError("branch_base_mismatch");
  }
}

/** The retained projection returned by the branch author's scoped changeset application reader. */
export interface ComparedApplication {
  readonly branchStatus: "applying" | "ready" | "apply_failed";
  readonly status: "applying" | "ready" | "apply_failed";
  readonly changesetId: string;
  readonly changesetHash: string;
  readonly manifestHash: string;
  readonly branchTimelineId: string;
  readonly commands: readonly (ReturnType<
    typeof changesetApplicationDeclaration
  >["evidence"]["commands"][number] & { readonly receipt: { readonly status: string } | null })[];
}

export function appliedPreviewIntent(
  application: ComparedApplication | null,
  prepared: Parameters<typeof changesetApplicationDeclaration>[0] & {
    readonly manifestHash: string;
  },
  preview: RecordedFork,
) {
  if (application === null) return { status: "application_unavailable" } as const;
  if (
    application.branchTimelineId !== preview.branchTimelineId ||
    application.manifestHash !== preview.manifestHash ||
    prepared.branchTimelineId !== preview.branchTimelineId ||
    prepared.manifestHash !== preview.manifestHash ||
    application.changesetId !== prepared.changeset.changesetId ||
    application.changesetHash !== prepared.changesetHash
  )
    throw new BranchRefusedError("branch_base_mismatch");
  if (application.branchStatus !== "ready")
    return {
      status: "application_not_ready",
      applicationStatus: application.branchStatus,
    } as const;
  if (application.status !== "ready")
    return { status: "application_not_ready", applicationStatus: application.status } as const;
  if (
    canonicalSerialize(application.commands.map(({ receipt: _receipt, ...command }) => command)) !==
      canonicalSerialize(
        changesetApplicationDeclaration(prepared, preview.manifestHash).evidence.commands,
      ) ||
    application.commands.some(({ receipt }) => receipt?.status !== "committed")
  )
    throw new Error("ready application lacks its committed operation receipts");
  return {
    status: "ready",
    ...summarizePreviewIntent(prepared.changeset, prepared.changesetHash),
  } as const;
}

interface RecordedDecisionStep {
  readonly fork: RecordedFork;
  readonly ceiling: PrivacyCeiling;
  readonly advance: Pick<WorldCommandResult, "commandId" | "outcome" | "value">;
  readonly why: Pick<
    RecordedWhy,
    "tenantId" | "worldId" | "timelineId" | "spaceId" | "commandId" | "receiptStatus" | "traces"
  >;
}

/** One completed advance on each fork, using the same actor and simulation-time bounds. */
export function compareRecordedPreviewDecisionStep(
  scope: Pick<BrowserScope, "tenantId" | "worldId" | "spaceId">,
  actorId: ObjectId,
  through: bigint,
  control: RecordedDecisionStep,
  preview: RecordedDecisionStep,
): FirstPreviewDecisionChange | { readonly label: "consequence"; readonly status: "unavailable" } {
  if (
    ![control, preview].every((run) => run.ceiling.allowedCategories.includes("private_cognition"))
  )
    return { label: "consequence", status: "withheld" };
  verifyPreviewControlCut(scope, preview.fork, control.fork);
  const cut = control.fork.manifest.partitionHeads.find((head) => head.spaceId === scope.spaceId);
  if (!cut || through < BigInt(cut.simulationTime))
    throw new BranchRefusedError("branch_base_mismatch");
  for (const { fork, advance, why } of [control, preview]) {
    if (
      why.tenantId !== scope.tenantId ||
      why.worldId !== scope.worldId ||
      why.spaceId !== scope.spaceId ||
      why.timelineId !== fork.branchTimelineId ||
      why.commandId !== advance.commandId
    )
      throw new BranchRefusedError("branch_base_mismatch");
    if (
      advance.outcome !== "committed" ||
      advance.value.status !== "committed" ||
      !advance.value.complete ||
      advance.value.simulationTime !== through.toString() ||
      why.receiptStatus !== "committed" ||
      why.traces.status !== "available"
    )
      return { label: "consequence", status: "unavailable" };
  }
  const source = (run: RecordedDecisionStep) => ({
    ceiling: run.ceiling,
    choices: run.why.traces.drafts
      .filter((draft) => draft.objectId === actorId)
      .map((draft) => {
        const simulationTime = simulationTimeMs(BigInt(draft.simulationTime));
        if (simulationTime < BigInt(cut.simulationTime) || simulationTime > through)
          throw new BranchRefusedError("branch_base_mismatch");
        const { kind, targetObjectId } = draft.selectedAction;
        return {
          objectId: actorId,
          simulationTime,
          selectedAction: targetObjectId === null ? { kind } : { kind, targetObjectId },
        };
      }),
  });
  return firstPreviewDecisionChange(source(control), source(preview));
}

type PairedRunIdentity = Pick<
  PairedPreviewAdvanceRequest,
  "scope" | "runId" | "previewTimelineId" | "controlTimelineId"
>;

export function pairedPreviewRunKey(input: PairedRunIdentity, principal: PrincipalId) {
  return sha256Hex(
    canonicalBytes([
      principal,
      input.scope,
      input.runId,
      input.previewTimelineId,
      input.controlTimelineId,
    ]),
  );
}

export interface RecordedFixtureTurn {
  readonly fixture: "greeting-v1";
  readonly actorHash: string;
  readonly controlSessionHash: string;
  readonly previewSessionHash: string;
}

export type RecordedPairedAdvance = PairedPreviewAdvanceRequest<RecordedFixtureTurn>;

export function recordedFixtureTurn(
  input: PairedFixtureTurn | RecordedFixtureTurn,
): RecordedFixtureTurn {
  if ("controlSessionHash" in input) return input;
  const hash = (id: string) => sha256Hex(new TextEncoder().encode(id));
  return {
    fixture: input.fixture,
    actorHash: hash(input.actorId),
    controlSessionHash: hash(input.controlSessionId),
    previewSessionHash: hash(input.previewSessionId),
  };
}

export function pairedPreviewFence(
  input: PairedPreviewAdvanceRequest | RecordedPairedAdvance,
  principal: PrincipalId,
) {
  const { action: _action, expectedControlVersion: _version, ...plan } = input;
  return {
    runKey: pairedPreviewRunKey(input, principal),
    declarationHash: sha256Hex(
      canonicalBytes(
        plan.fixtureTurn ? { ...plan, fixtureTurn: recordedFixtureTurn(plan.fixtureTurn) } : plan,
      ),
    ),
  };
}
