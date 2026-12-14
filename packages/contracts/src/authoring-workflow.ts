import { type BrowserScope, decodeBrowserScope } from "./browser-protocol.js";
import type { AuthorityDecisionId, CommandId, RunId, TimelineId } from "./ids.js";
import { decodeOpaqueId } from "./ids.js";
import { ContractDecodeError, exactKeys, literalVersion, record } from "./validation.js";
export const AUTHORING_WORKFLOW_STATES = Object.freeze([
  "requested",
  "compiling",
  "clarification_wait",
  "validating",
  "preview_creating",
  "preview_applying",
  "preview_ready",
  "review_wait",
  "rebasing",
  "promotion_wait",
  "promoting",
  "completed",
  "rejected",
  "cancelled",
  "failed",
  "expired",
  "conflicted",
] as const);
export type AuthoringWorkflowState = (typeof AUTHORING_WORKFLOW_STATES)[number];
export type AuthoringWorkflowWait = "clarification_wait" | "review_wait" | "promotion_wait";
/** Seven days per the owner decision in issue #535, expressed in wall-clock milliseconds. */
export const AUTHORING_WORKFLOW_WAIT_MS = 7n * 24n * 60n * 60n * 1000n;

export interface AuthoringWorkflowConflict {
  readonly operationId: string;
  readonly classification:
    | "modified_reference"
    | "moved_reference"
    | "deleted_reference"
    | "occupancy"
    | "rule_policy_incompatibility"
    | "permission"
    | "asset_version"
    | "schema_migration"
    | "pack_change"
    | "budget";
  readonly evidenceHash: string;
}

/** References to committed evidence, not a replacement for its original records. */
export interface AuthoringWorkflowEvidence {
  readonly changesetHash?: string;
  readonly branchTimelineId?: TimelineId;
  readonly manifestHash?: string;
  readonly comparisonHash?: string;
  readonly rebasedChangesetHash?: string;
  readonly conflicts?: readonly AuthoringWorkflowConflict[];
  readonly previewReceipts?: readonly CommandId[];
  readonly promotionReceipts?: readonly CommandId[];
  readonly answersDecisionId?: AuthorityDecisionId;
  readonly reviewDecisionId?: AuthorityDecisionId;
  readonly confirmationDecisionId?: AuthorityDecisionId;
  readonly reasonCode?: string;
}

export interface AuthoringWorkflowSnapshot {
  readonly applicationRunId: RunId;
  readonly state: AuthoringWorkflowState;
  readonly revision: bigint;
  readonly enteredAt: bigint;
  readonly waitExpiresAt?: bigint;
  readonly evidence: AuthoringWorkflowEvidence;
}

function isWait(state: AuthoringWorkflowState): state is AuthoringWorkflowWait {
  return state === "clarification_wait" || state === "review_wait" || state === "promotion_wait";
}

export function immutableAuthoringWorkflowEvidence(
  evidence: AuthoringWorkflowEvidence,
): AuthoringWorkflowEvidence {
  return Object.freeze({
    ...evidence,
    ...(evidence.conflicts === undefined
      ? {}
      : {
          conflicts: Object.freeze(
            evidence.conflicts.map((conflict) => Object.freeze({ ...conflict })),
          ),
        }),
    ...(evidence.previewReceipts === undefined
      ? {}
      : { previewReceipts: Object.freeze([...evidence.previewReceipts]) }),
    ...(evidence.promotionReceipts === undefined
      ? {}
      : { promotionReceipts: Object.freeze([...evidence.promotionReceipts]) }),
  });
}

/** Decode the canonical stored snapshot before allowing it to drive a durable step. */
export function decodeAuthoringWorkflowSnapshot(value: unknown): AuthoringWorkflowSnapshot {
  const object = (v: unknown, path: string): Record<string, unknown> => {
    if (v === null || typeof v !== "object" || Array.isArray(v))
      throw new ContractDecodeError(path, "expected object");
    return v as Record<string, unknown>;
  };
  const text = (v: unknown, path: string): string => {
    if (typeof v !== "string" || v.length === 0)
      throw new ContractDecodeError(path, "expected nonempty string");
    return v;
  };
  const integer = (v: unknown, path: string): bigint => {
    if (typeof v === "bigint" && v >= 0n) return v;
    if (typeof v === "string" && /^(0|[1-9][0-9]*)$/u.test(v)) return BigInt(v);
    throw new ContractDecodeError(path, "expected nonnegative canonical integer");
  };
  const row = object(value, "authoringWorkflow");
  exactKeys(
    row,
    ["applicationRunId", "state", "revision", "enteredAt", "evidence"],
    ["waitExpiresAt"],
    "authoringWorkflow",
  );
  const state = text(row.state, "state");
  if (!(AUTHORING_WORKFLOW_STATES as readonly string[]).includes(state))
    throw new ContractDecodeError("state", "unknown workflow state");
  const evidence = object(row.evidence, "evidence");
  exactKeys(
    evidence,
    [],
    [
      "changesetHash",
      "branchTimelineId",
      "manifestHash",
      "comparisonHash",
      "rebasedChangesetHash",
      "conflicts",
      "previewReceipts",
      "promotionReceipts",
      "answersDecisionId",
      "reviewDecisionId",
      "confirmationDecisionId",
      "reasonCode",
    ],
    "evidence",
  );
  for (const [key, v] of Object.entries(evidence)) {
    if (key === "conflicts") {
      if (!Array.isArray(v)) throw new ContractDecodeError(key, "expected array");
      for (const item of v) {
        const conflict = object(item, key);
        exactKeys(conflict, ["operationId", "classification", "evidenceHash"], [], key);
        text(conflict.operationId, key);
        if (
          ![
            "modified_reference",
            "moved_reference",
            "deleted_reference",
            "occupancy",
            "rule_policy_incompatibility",
            "permission",
            "asset_version",
            "schema_migration",
            "pack_change",
            "budget",
          ].includes(text(conflict.classification, key))
        )
          throw new ContractDecodeError(key, "unknown conflict classification");
        text(conflict.evidenceHash, key);
      }
    } else if (key === "previewReceipts" || key === "promotionReceipts") {
      if (!Array.isArray(v)) throw new ContractDecodeError(key, "expected array");
      for (const id of v) decodeOpaqueId(id, "CommandId");
    } else {
      text(v, key);
      if (key === "branchTimelineId") decodeOpaqueId(v, "TimelineId");
      if (key.endsWith("DecisionId")) decodeOpaqueId(v, "AuthorityDecisionId");
    }
  }
  const enteredAt = integer(row.enteredAt, "enteredAt");
  const revision = integer(row.revision, "revision");
  const waitExpiresAt =
    row.waitExpiresAt === undefined ? undefined : integer(row.waitExpiresAt, "waitExpiresAt");
  const typedState = state as AuthoringWorkflowState;
  if (
    isWait(typedState)
      ? waitExpiresAt !== enteredAt + AUTHORING_WORKFLOW_WAIT_MS
      : waitExpiresAt !== undefined
  )
    throw new ContractDecodeError("waitExpiresAt", "invalid state deadline");
  const required: Partial<Record<AuthoringWorkflowState, readonly string[]>> = {
    clarification_wait: ["changesetHash"],
    validating: ["changesetHash"],
    preview_creating: ["changesetHash"],
    preview_applying: ["changesetHash", "branchTimelineId", "manifestHash"],
    preview_ready: ["changesetHash", "branchTimelineId", "manifestHash", "previewReceipts"],
    review_wait: [
      "changesetHash",
      "branchTimelineId",
      "manifestHash",
      "previewReceipts",
      "comparisonHash",
    ],
    rebasing: [
      "changesetHash",
      "branchTimelineId",
      "manifestHash",
      "previewReceipts",
      "comparisonHash",
      "reviewDecisionId",
    ],
    promotion_wait: [
      "changesetHash",
      "branchTimelineId",
      "manifestHash",
      "previewReceipts",
      "comparisonHash",
      "reviewDecisionId",
      "rebasedChangesetHash",
      "conflicts",
    ],
    promoting: [
      "changesetHash",
      "branchTimelineId",
      "manifestHash",
      "previewReceipts",
      "comparisonHash",
      "reviewDecisionId",
      "rebasedChangesetHash",
      "conflicts",
      "confirmationDecisionId",
    ],
    completed: ["promotionReceipts"],
    conflicted: ["rebasedChangesetHash", "conflicts"],
  };
  for (const key of required[typedState] ?? [])
    if (!(key in evidence)) throw new ContractDecodeError("evidence." + key, "required for state");
  if ((state === "requested") !== (revision === 0n))
    throw new ContractDecodeError("revision", "invalid initial revision");
  return Object.freeze({
    applicationRunId: decodeOpaqueId(row.applicationRunId, "RunId"),
    state: typedState,
    revision,
    enteredAt,
    ...(waitExpiresAt === undefined ? {} : { waitExpiresAt }),
    evidence: immutableAuthoringWorkflowEvidence(evidence as AuthoringWorkflowEvidence),
  });
}

export interface AuthoringWorkflowRequest extends BrowserScope {
  readonly version: 1;
  readonly applicationRunId: RunId;
}
/** A hand-authored changeset in the existing canonical-node encoding. */
export interface StartAuthoringWorkflowRequest extends AuthoringWorkflowRequest {
  readonly changeset: unknown;
}
export function decodeStartAuthoringWorkflowRequest(value: unknown): StartAuthoringWorkflowRequest {
  const row = record(value, "startAuthoringWorkflowRequest");
  exactKeys(
    row,
    ["version", "tenantId", "worldId", "timelineId", "spaceId", "applicationRunId", "changeset"],
    [],
    "startAuthoringWorkflowRequest",
  );
  const { changeset, ...request } = row;
  return { ...decodeAuthoringWorkflowRequest(request), changeset };
}
export interface AuthoringWorkflowView extends BrowserScope {
  readonly version: 1;
  readonly snapshot: AuthoringWorkflowSnapshot;
}
export function decodeAuthoringWorkflowRequest(value: unknown): AuthoringWorkflowRequest {
  const row = record(value, "authoringWorkflowRequest");
  exactKeys(
    row,
    ["version", "tenantId", "worldId", "timelineId", "spaceId", "applicationRunId"],
    [],
    "authoringWorkflowRequest",
  );
  literalVersion(row.version, 1, "authoringWorkflowRequest.version");
  const { version: _, applicationRunId, ...scope } = row;
  return {
    ...decodeBrowserScope(scope),
    version: 1,
    applicationRunId: decodeOpaqueId(applicationRunId, "RunId"),
  };
}
export function decodeAuthoringWorkflowView(value: unknown): AuthoringWorkflowView {
  const row = record(value, "authoringWorkflowView");
  exactKeys(
    row,
    ["version", "tenantId", "worldId", "timelineId", "spaceId", "snapshot"],
    [],
    "authoringWorkflowView",
  );
  literalVersion(row.version, 1, "authoringWorkflowView.version");
  const { version: _, snapshot, ...scope } = row;
  return {
    ...decodeBrowserScope(scope),
    version: 1,
    snapshot: decodeAuthoringWorkflowSnapshot(snapshot),
  };
}
export function encodeAuthoringWorkflowView(value: AuthoringWorkflowView): unknown {
  return {
    ...value,
    snapshot: {
      ...value.snapshot,
      revision: value.snapshot.revision.toString(),
      enteredAt: value.snapshot.enteredAt.toString(),
      ...(value.snapshot.waitExpiresAt === undefined
        ? {}
        : { waitExpiresAt: value.snapshot.waitExpiresAt.toString() }),
    },
  };
}
