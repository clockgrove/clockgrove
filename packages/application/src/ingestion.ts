import {
  type ArtifactId,
  type AuthorityDecisionId,
  type CommandId,
  ContractDecodeError,
  decodeOpaqueId,
  decodePrivacyCategory,
  type IngestionAuthorityMode,
  type IngestionMediaType,
  type IngestionRefreshPolicy,
  type IngestionRejectionReason,
  type IngestionRetention,
  type IngestionState,
  type IngestionStep,
  type PartitionId,
  type PrincipalId,
  type PrivacyCategory,
  type SpaceId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import type { ArtifactStore } from "./artifacts.js";
import { lifecycleRecord } from "./lifecycle-workflows.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";

/** Strict reference to an accepted ingestion request; the only fields crossing the Workflow boundary. */
export interface IngestionWorkflowEnvelope {
  readonly version: 1;
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
  readonly requestId: string;
  readonly privacyClass: PrivacyCategory;
}

const ENVELOPE_FIELDS = [
  "version",
  "tenantId",
  "worldId",
  "timelineId",
  "spaceId",
  "requestId",
  "privacyClass",
];
const REQUEST_ID = /^ingestion:[0-9a-f]{64}$/u;

export function decodeIngestionWorkflowEnvelope(value: unknown): IngestionWorkflowEnvelope {
  const input = lifecycleRecord(value, "ingestionWorkflow");
  if (
    input.version !== 1 ||
    Object.keys(input).length !== ENVELOPE_FIELDS.length ||
    Object.keys(input).some((key) => !ENVELOPE_FIELDS.includes(key))
  ) {
    throw new ContractDecodeError("ingestionWorkflow", "expected exact version-1 reference");
  }
  if (typeof input.requestId !== "string" || !REQUEST_ID.test(input.requestId))
    throw new ContractDecodeError(
      "ingestionWorkflow.requestId",
      "expected an ingestion request ID",
    );
  const privacyClass = decodePrivacyCategory(input.privacyClass, "ingestionWorkflow.privacyClass");
  if (privacyClass === "credential")
    throw new ContractDecodeError("ingestionWorkflow.privacyClass", "credential is refused");
  return {
    version: 1,
    tenantId: decodeOpaqueId(input.tenantId, "TenantId"),
    worldId: decodeOpaqueId(input.worldId, "WorldId"),
    timelineId: decodeOpaqueId(input.timelineId, "TimelineId"),
    spaceId: decodeOpaqueId(input.spaceId, "SpaceId"),
    requestId: input.requestId,
    privacyClass,
  };
}

const utf8 = new TextEncoder();

/** Lowercase SHA-256 hex of the bytes. */
export async function ingestionSourceSha256(bytes: Uint8Array): Promise<string> {
  const owned =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", owned));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Length-prefixed so no two part lists frame to the same string. */
function frame(parts: readonly string[]): string {
  return parts.map((part) => `${utf8.encode(part).length}:${part}`).join("|");
}

export async function ingestionRequestId(input: {
  readonly principalId: PrincipalId;
  readonly worldId: WorldId;
  readonly sourceSha256Hex: string;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
  /** Already sorted, as `decodeIngestionRequest` returns them. */
  readonly targetSpaceIds: readonly SpaceId[];
  readonly clientRequestKey: string;
}): Promise<string> {
  const framed = frame([
    "clockgrove-ingestion-request-v1",
    input.principalId,
    input.worldId,
    input.sourceSha256Hex,
    input.timelineId,
    input.spaceId,
    input.targetSpaceIds.join(","),
    input.clientRequestKey,
  ]);
  return `ingestion:${await ingestionSourceSha256(utf8.encode(framed))}`;
}

/**
 * One artifact per source bytes, scope and stored metadata, so a retried store step puts the same
 * artifact and every request it serves agrees with the artifact's immutable media type and retention.
 */
export async function ingestionArtifactId(input: {
  readonly sourceSha256Hex: string;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
  readonly privacyClass: PrivacyCategory;
  readonly mediaType: IngestionMediaType;
  readonly retention: IngestionRetention;
}): Promise<ArtifactId> {
  const framed = frame([
    "clockgrove-ingestion-artifact-v2",
    input.worldId,
    input.timelineId,
    input.spaceId,
    input.privacyClass,
    input.mediaType,
    input.retention,
  ]);
  const scopeHash = await ingestionSourceSha256(utf8.encode(framed));
  return `ingestion-source:${input.sourceSha256Hex}:${scopeHash.slice(0, 32)}` as ArtifactId;
}

/** The world's system principal, with a ceiling of exactly the request's class. */
export function ingestionSystemAuthorization(
  envelope: IngestionWorkflowEnvelope,
): RuntimeAuthorizationContext {
  return {
    tenantId: envelope.tenantId,
    principalId: `system:world:${envelope.worldId}` as PrincipalId,
    privacyCeiling: { version: 1, allowedCategories: [envelope.privacyClass] },
  };
}

export interface IngestionRequestRecord {
  readonly requestId: string;
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
  readonly partitionId: PartitionId;
  readonly targetSpaceIds: readonly SpaceId[];
  readonly principalId: PrincipalId;
  /** 64 lowercase hex. */
  readonly sourceSha256: string;
  readonly mediaType: IngestionMediaType;
  readonly byteLength: number;
  readonly privacyClass: PrivacyCategory;
  readonly authorityMode: IngestionAuthorityMode;
  readonly retention: IngestionRetention;
  readonly refresh: IngestionRefreshPolicy;
  readonly clientRequestKey: string;
  readonly state: IngestionState;
  readonly failedStep?: IngestionStep;
  readonly rejectionReason?: IngestionRejectionReason;
  readonly artifactId?: ArtifactId;
}

export interface IngestionEventRecord {
  readonly requestId: string;
  readonly sequence: number;
  readonly fromState?: IngestionState;
  readonly toState: IngestionState;
  readonly principalId: PrincipalId;
  readonly commandId: CommandId;
  readonly authorityDecisionId: AuthorityDecisionId;
  readonly step?: IngestionStep;
  readonly reason?: IngestionRejectionReason;
}

export type IngestionTransition =
  | { readonly from: "requested"; readonly to: "policy_validated" }
  | {
      readonly from: "requested";
      readonly to: "rejected";
      readonly reason: IngestionRejectionReason;
    }
  | {
      readonly from: "policy_validated";
      readonly to: "artifact_stored";
      readonly artifactId: ArtifactId;
    }
  | { readonly from: "artifact_stored"; readonly to: "available" }
  | {
      readonly from: "requested" | "policy_validated" | "artifact_stored";
      readonly to: "failed";
      readonly step: IngestionStep;
    };

export interface NewIngestionRequest
  extends Omit<
    IngestionRequestRecord,
    "state" | "failedStep" | "rejectionReason" | "artifactId" | "partitionId"
  > {
  readonly source: Uint8Array;
  readonly correlationId: string;
  readonly membershipId?: string;
  readonly personaId?: string;
}

/** The request ID already names a request with a different body. */
export class IngestionRequestConflictError extends Error {
  constructor(readonly requestId: string) {
    super("ingestion request ID already holds a different request");
    this.name = "IngestionRequestConflictError";
  }
}

/** The database refused the requester: no ingest membership in the scope. */
export class IngestionRequestRefusedError extends Error {
  constructor(readonly requestId: string) {
    super("ingestion request refused");
    this.name = "IngestionRequestRefusedError";
  }
}

export interface IngestionStore {
  /** Requester's write of `requested` with the staged bytes. Exact repeat: `{ record, created: false }`. */
  request(
    authorization: RuntimeAuthorizationContext,
    input: NewIngestionRequest,
  ): Promise<{ readonly record: IngestionRequestRecord; readonly created: boolean }>;
  read(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<IngestionRequestRecord | undefined>;
  /** Staged bytes while state is requested/policy_validated, else undefined. */
  stagedSource(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<Uint8Array | undefined>;
  /** `clockgrove.ingestion_policy_refusal` for the request: undefined when it passes. */
  policyRefusal(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<IngestionRejectionReason | undefined>;
  /**
   * One transaction: receipt, allow decision, event, request row. False when the row is not in
   * `from` (already moved): nothing written.
   */
  transition(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
    change: IngestionTransition,
  ): Promise<boolean>;
  events(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<readonly IngestionEventRecord[]>;
}

export interface IngestionPorts {
  readonly store: IngestionStore;
  readonly artifacts: ArtifactStore;
}

export type IngestionStepOutcome =
  | { readonly disposition: "continue" }
  | { readonly disposition: "done"; readonly state: IngestionState };

const STEP_STATE = {
  policy: "requested",
  store: "policy_validated",
  publish: "artifact_stored",
} as const satisfies Record<IngestionStep, IngestionState>;

/** The step the current state needs, or undefined when the workflow has nothing left to do. */
export function ingestionStepFor(state: IngestionState): IngestionStep | undefined {
  if (state === "requested") return "policy";
  if (state === "policy_validated") return "store";
  if (state === "artifact_stored") return "publish";
  return undefined;
}

async function readRequest(
  envelope: IngestionWorkflowEnvelope,
  ports: IngestionPorts,
): Promise<IngestionRequestRecord> {
  const record = await ports.store.read(ingestionSystemAuthorization(envelope), envelope);
  if (record === undefined) throw new Error(`ingestion request ${envelope.requestId} not found`);
  return record;
}

/** Runs the one step the request's current state needs; idempotent; throws on a transient failure. */
export async function runIngestionStep(
  envelope: IngestionWorkflowEnvelope,
  ports: IngestionPorts,
): Promise<IngestionStepOutcome> {
  return stepFrom(envelope, ports, await readRequest(envelope, ports));
}

async function stepFrom(
  envelope: IngestionWorkflowEnvelope,
  ports: IngestionPorts,
  record: IngestionRequestRecord,
): Promise<IngestionStepOutcome> {
  const authorization = ingestionSystemAuthorization(envelope);
  switch (record.state) {
    case "requested": {
      const reason = await ports.store.policyRefusal(authorization, envelope);
      await ports.store.transition(
        authorization,
        envelope,
        reason === undefined
          ? { from: "requested", to: "policy_validated" }
          : { from: "requested", to: "rejected", reason },
      );
      return { disposition: "continue" };
    }
    case "policy_validated": {
      const artifactId = await storeSource(envelope, ports, record);
      await ports.store.transition(authorization, envelope, {
        from: "policy_validated",
        to: "artifact_stored",
        artifactId,
      });
      return { disposition: "continue" };
    }
    case "artifact_stored":
      await ports.store.transition(authorization, envelope, {
        from: "artifact_stored",
        to: "available",
      });
      return { disposition: "continue" };
    default:
      return { disposition: "done", state: record.state };
  }
}

async function storeSource(
  envelope: IngestionWorkflowEnvelope,
  ports: IngestionPorts,
  record: IngestionRequestRecord,
): Promise<ArtifactId> {
  const authorization = ingestionSystemAuthorization(envelope);
  const bytes = await ports.store.stagedSource(authorization, envelope);
  if (bytes === undefined)
    throw new Error(`ingestion request ${record.requestId} has no staged source`);
  const artifactId = await ingestionArtifactId({
    sourceSha256Hex: record.sourceSha256,
    worldId: record.worldId,
    timelineId: record.timelineId,
    spaceId: record.spaceId,
    privacyClass: record.privacyClass,
    mediaType: record.mediaType,
    retention: record.retention,
  });
  const ref = await ports.artifacts.put(authorization, {
    tenantId: record.tenantId,
    worldId: record.worldId,
    timelineId: record.timelineId,
    partitionId: record.partitionId,
    spaceId: record.spaceId,
    artifactId,
    bytes,
    mediaType: record.mediaType,
    privacyClass: record.privacyClass,
    retentionClass: record.retention,
  });
  return ref.artifactId;
}

/**
 * Records `failed` with the step named and answers the request's state after it. When the request
 * already moved past the step (the last attempt committed but its reply was lost), nothing is written
 * and the state it holds is answered, so the caller can carry on from it.
 */
export async function failIngestion(
  envelope: IngestionWorkflowEnvelope,
  ports: IngestionPorts,
  step: IngestionStep,
): Promise<IngestionState> {
  const authorization = ingestionSystemAuthorization(envelope);
  const record = await readRequest(envelope, ports);
  const from = STEP_STATE[step];
  if (record.state !== from) return record.state;
  await ports.store.transition(authorization, envelope, { from, to: "failed", step });
  return (await readRequest(envelope, ports)).state;
}

/** Retries after the first attempt of each step (issue decision). */
export const INGESTION_STEP_RETRIES = 3;
/** The first retry's delay; each later retry doubles it. */
export const INGESTION_RETRY_BASE_DELAY_MS = 1_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Local driver: runs steps until a terminal state, retrying each step with backoff, then records
 * `failed` naming the step. Each attempt re-reads canonical progress, so a rerun after a crash resumes.
 */
export async function runIngestionWorkflow(
  envelope: IngestionWorkflowEnvelope,
  ports: IngestionPorts,
  options: { readonly sleep?: (ms: number) => Promise<void> } = {},
): Promise<IngestionState> {
  const sleep = options.sleep ?? defaultSleep;
  let step: IngestionStep | undefined;
  let failures = 0;
  for (;;) {
    try {
      const record = await readRequest(envelope, ports);
      const next = ingestionStepFor(record.state);
      if (next === undefined) return record.state;
      if (next !== step) {
        step = next;
        failures = 0;
      }
      const outcome = await stepFrom(envelope, ports, record);
      if (outcome.disposition === "done") return outcome.state;
    } catch (error) {
      failures += 1;
      if (failures > INGESTION_STEP_RETRIES) {
        if (step === undefined) throw error;
        const state = await failIngestion(envelope, ports, step);
        // The last attempt moved the request on before failing to answer: carry on from there.
        if (ingestionStepFor(state) === undefined) return state;
        continue;
      }
      await sleep(INGESTION_RETRY_BASE_DELAY_MS * 2 ** (failures - 1));
    }
  }
}
