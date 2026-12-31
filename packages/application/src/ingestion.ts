import {
  type ArtifactId,
  type AuthorityDecisionId,
  type CommandId,
  ContractDecodeError,
  decodeOpaqueId,
  decodePrivacyCategory,
  type ExternalObservationInterpretation,
  exactKeys,
  INGESTION_INDEX_VERSION,
  type IngestionAuthorityMode,
  type IngestionFailureReason,
  type IngestionMediaType,
  type IngestionRefreshPolicy,
  type IngestionRejectionReason,
  type IngestionRetention,
  type IngestionState,
  type IngestionStep,
  type PartitionId,
  type PrincipalId,
  type PrivacyCategory,
  type QueueEnvelope,
  type RecordedExternalObservation,
  type SpaceId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import {
  ArtifactConflictError,
  type ArtifactEraser,
  ArtifactNotFoundError,
  type ArtifactStore,
} from "./artifacts.js";
import {
  type ExternalObservationPorts,
  interpretObservation,
  normalizeCapturedObservation,
} from "./external-observation.js";
import {
  chunkIngestionExtraction,
  extractIngestionSource,
  type IngestionChunkSpan,
  type IngestionExtraction,
  type IngestionPdfExtractor,
  type IngestionTranscriptionPort,
  type IngestionTranscriptWord,
  ingestionExtractableCharacters,
} from "./ingestion-extraction.js";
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

/** An immutable chunk reference, with no text or artifact bytes crossing Queue. */
export interface IngestionIndexChunk {
  readonly ordinal: number;
  readonly contentSha256: string;
}

export interface IngestionIndexPayload extends IngestionIndexChunk {
  readonly requestId: string;
  readonly spaceId: SpaceId;
  readonly privacyClass: PrivacyCategory;
  readonly indexVersion: typeof INGESTION_INDEX_VERSION;
}

export function ingestionIndexMessage(
  envelope: IngestionWorkflowEnvelope,
  chunk: IngestionIndexChunk,
): QueueEnvelope<IngestionIndexPayload> {
  return {
    schemaVersion: 2,
    channel: "cognitive-indexing",
    tenantId: envelope.tenantId,
    worldId: envelope.worldId,
    timelineId: envelope.timelineId,
    messageId: `${envelope.requestId}:${chunk.ordinal}:${chunk.contentSha256}:${INGESTION_INDEX_VERSION}`,
    correlationId: decodeOpaqueId(envelope.requestId, "CorrelationId"),
    attemptHint: 0,
    payload: {
      requestId: envelope.requestId,
      spaceId: envelope.spaceId,
      privacyClass: envelope.privacyClass,
      indexVersion: INGESTION_INDEX_VERSION,
      ...chunk,
    },
  };
}

export function ingestionIndexReference(message: QueueEnvelope<unknown>): {
  readonly envelope: IngestionWorkflowEnvelope;
  readonly chunk: IngestionIndexChunk;
} {
  const path = "queue.payload";
  const input = lifecycleRecord(message.payload, path);
  exactKeys(
    input,
    ["requestId", "spaceId", "privacyClass", "ordinal", "contentSha256", "indexVersion"],
    [],
    path,
  );
  const envelope = decodeIngestionWorkflowEnvelope({
    version: 1,
    tenantId: message.tenantId,
    worldId: message.worldId,
    timelineId: message.timelineId,
    spaceId: input.spaceId,
    requestId: input.requestId,
    privacyClass: input.privacyClass,
  });
  if (
    typeof input.ordinal !== "number" ||
    !Number.isInteger(input.ordinal) ||
    input.ordinal < 0 ||
    input.ordinal > 2_147_483_647 ||
    typeof input.contentSha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(input.contentSha256) ||
    input.indexVersion !== INGESTION_INDEX_VERSION ||
    envelope.privacyClass === "public_scene"
  )
    throw new ContractDecodeError(path, "expected a versioned ingestion chunk reference");
  const chunk = { ordinal: input.ordinal, contentSha256: input.contentSha256 };
  const expected = ingestionIndexMessage(envelope, chunk);
  if (message.messageId !== expected.messageId || message.correlationId !== expected.correlationId)
    throw new ContractDecodeError(path, "index identity does not match the reference");
  return { envelope, chunk };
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
  readonly targetWorld?: boolean;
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
    ...(input.targetWorld ? ["world"] : []),
  ]);
  return `ingestion:${await ingestionSourceSha256(utf8.encode(framed))}`;
}

/**
 * One artifact per source bytes and scope (world, timeline, space, privacy class): every field the
 * artifact store keeps is a function of these, so every request for the same bytes and scope agrees
 * with the stored artifact and reuses it. The declared media type and retention stay on each request.
 */
export async function ingestionArtifactId(input: {
  readonly sourceSha256Hex: string;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
  readonly privacyClass: PrivacyCategory;
}): Promise<ArtifactId> {
  const framed = frame([
    "clockgrove-ingestion-artifact-v3",
    input.worldId,
    input.timelineId,
    input.spaceId,
    input.privacyClass,
  ]);
  const scopeHash = await ingestionSourceSha256(utf8.encode(framed));
  return `ingestion-source:${input.sourceSha256Hex}:${scopeHash.slice(0, 32)}` as ArtifactId;
}

const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];

/**
 * The stored artifact's media type, from its bytes alone so two requests can never disagree on it:
 * `application/pdf` for the PDF signature, else `text/plain`. The request keeps its declared type.
 */
export function ingestionArtifactMediaType(bytes: Uint8Array): "application/pdf" | "text/plain" {
  return PDF_SIGNATURE.every((byte, index) => bytes[index] === byte)
    ? "application/pdf"
    : "text/plain";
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
  readonly targetWorld?: boolean;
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
  readonly arrivedAt: string;
  readonly observation?: RecordedExternalObservation;
  readonly observationInterpretation?: ExternalObservationInterpretation;
  readonly failedStep?: IngestionStep;
  readonly rejectionReason?: IngestionRejectionReason;
  readonly failureReason?: IngestionFailureReason;
  readonly artifactId?: ArtifactId;
  /** Recorded by the extract step. */
  readonly extraction?: IngestionExtractionRecord;
}

/** What the extract step recorded: the extractor that the chunks must come from, and the text's size. */
export interface IngestionExtractionRecord {
  readonly extractor: string;
  readonly extractorVersion: string;
  /** Non-whitespace code points of the extracted text: the coverage denominator. */
  readonly extractableCharacters: number;
  readonly transcript?: readonly IngestionTranscriptWord[];
}

/** A chunk to write: its span; its hash is the store's, its provenance the request row's. */
export interface IngestionChunkWrite extends IngestionChunkSpan {
  readonly ordinal: number;
}

/** A stored chunk with its provenance (`clockgrove.ingestion_chunks`). */
export interface IngestionChunkRecord extends IngestionChunkWrite {
  /** Lowercase SHA-256 hex of the content's UTF-8 bytes. */
  readonly contentSha256: string;
  readonly requestId: string;
  readonly artifactId: ArtifactId;
  /** The source artifact's SHA-256 hex. */
  readonly sourceSha256: string;
  readonly extractor: string;
  readonly extractorVersion: string;
  readonly authorityMode: IngestionAuthorityMode;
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
  readonly reason?: IngestionRejectionReason | IngestionFailureReason;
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
  | {
      readonly from: "artifact_stored";
      readonly to: "extracted";
      readonly extraction: IngestionExtractionRecord;
    }
  | {
      readonly from: "extracted";
      readonly to: "chunked";
      readonly chunks: readonly IngestionChunkWrite[];
    }
  | { readonly from: "chunked"; readonly to: "indexed" }
  | { readonly from: "indexed"; readonly to: "coverage_verified" }
  | { readonly from: "coverage_verified"; readonly to: "available" }
  | {
      readonly from: "coverage_verified";
      readonly to: "observation_recorded";
      readonly observation: RecordedExternalObservation;
    }
  | {
      readonly from: "observation_recorded";
      readonly to: "available";
      readonly observationInterpretation: ExternalObservationInterpretation;
    }
  | {
      readonly from: "indexed";
      readonly to: "failed";
      readonly step: "coverage";
      readonly reason: IngestionFailureReason;
      readonly artifactId?: undefined;
    }
  | {
      readonly from:
        | "requested"
        | "policy_validated"
        | "artifact_stored"
        | "extracted"
        | "chunked"
        | "indexed"
        | "coverage_verified";
      readonly to: "failed";
      readonly step: IngestionStep;
      readonly reason?: "transcription_unavailable";
      /**
       * A failed store step's derived artifact ID: recorded when an artifact row holds it (its put
       * committed but the `artifact_stored` transition never did), so the request cites the stored
       * copy and deleting the source can reach it.
       */
      readonly artifactId?: ArtifactId;
    };

export interface NewIngestionRequest
  extends Omit<
    IngestionRequestRecord,
    | "state"
    | "failedStep"
    | "rejectionReason"
    | "artifactId"
    | "partitionId"
    | "arrivedAt"
    | "observation"
    | "observationInterpretation"
  > {
  readonly source: Uint8Array;
  readonly correlationId: string;
  readonly membershipId?: string;
  readonly personaId?: string;
}

/** A requester's order to delete its source (`ingestion_deletions`, 0103). */
export interface IngestionDeletionInput {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
  readonly requestId: string;
  readonly principalId: PrincipalId;
  readonly correlationId: string;
  readonly membershipId?: string;
  readonly personaId?: string;
}

/** What a settle moved: the request's state after it, and each artifact now tombstoned. */
export interface IngestionSettlement {
  readonly state: IngestionState;
  /** Tombstoned artifacts whose bytes the caller erases: those it ended, and the request's own. */
  readonly tombstoned: readonly ArtifactId[];
}

/** No request of the caller's at this ID and scope. */
export class IngestionRequestNotFoundError extends Error {
  constructor(readonly requestId: string) {
    super("ingestion request not found");
    this.name = "IngestionRequestNotFoundError";
  }
}

/** Only an `available` source, or a `failed` one that stored its artifact, may be deleted. */
export class IngestionRequestNotDeletableError extends Error {
  constructor(
    readonly requestId: string,
    readonly state: IngestionState,
  ) {
    super(`ingestion request in ${state} cannot be deleted`);
    this.name = "IngestionRequestNotDeletableError";
  }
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

/** The world already holds 1,000 open or live requests: nothing was recorded. */
export class IngestionSourceLimitError extends Error {
  constructor(readonly requestId: string) {
    super("ingestion world source limit reached");
    this.name = "IngestionSourceLimitError";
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
  /**
   * The requester's deletion order, with its receipt and allowing decision. A repeat answers the
   * request as it is. Throws `IngestionRequestNotFoundError` for a request that is not the caller's
   * in this scope, `IngestionRequestNotDeletableError`, or `IngestionRequestRefusedError` when the
   * database refuses the requester (no live ingest membership of the request's scope).
   */
  requestDeletion(
    authorization: RuntimeAuthorizationContext,
    input: IngestionDeletionInput,
  ): Promise<IngestionRequestRecord>;
  /**
   * One transaction: every request among this one, the requests citing its artifact and its refresh
   * siblings whose end is due (`clockgrove.ingestion_end_due`) moves to it, each with its receipt,
   * decision and event, and each artifact no live request cites any more is tombstoned.
   */
  settle(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<IngestionSettlement>;
  /** `clockgrove.ingestion_coverage_met`: whether the chunks cover the policy's floor. */
  coverageMet(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<boolean>;
  /** The request's chunks in ordinal order. */
  chunks(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<readonly IngestionChunkRecord[]>;
  /** A page of chunk references that have no index row, in ordinal order. */
  pendingIndexChunks(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
    afterOrdinal: number,
  ): Promise<readonly IngestionIndexChunk[]>;
  /** `base` while it is not tombstoned, else `base:<n + 1>` after `n` tombstoned generations. */
  currentArtifactId(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
    base: ArtifactId,
  ): Promise<ArtifactId>;
}

export interface IngestionPorts {
  readonly graphExtraction?: (
    record: IngestionRequestRecord,
    pages: () => Promise<readonly { readonly page?: number; readonly text: string }[]>,
  ) => Promise<void>;
  /**
   * Records a source's terminal provider refusal and its case, when the graph step could not
   * (issue 270): retried on its own, it never repeats the refused model call.
   */
  readonly graphRefusal?: (
    record: IngestionRequestRecord,
    policyVersion: string | null,
  ) => Promise<void>;
  readonly store: IngestionStore;
  readonly artifacts: ArtifactStore & ArtifactEraser;
  readonly pdf: IngestionPdfExtractor;
  readonly transcription?: IngestionTranscriptionPort;
  readonly audioDuration?: (
    mediaType: IngestionMediaType,
    bytes: Uint8Array,
  ) => Promise<number | undefined>;
  readonly externalObservations?: ExternalObservationPorts;
  readonly enqueueIndex: (
    messages: readonly QueueEnvelope<IngestionIndexPayload>[],
  ) => Promise<void>;
}

/** Cloudflare Queues accepts no more than 100 messages in a batch. */
export const INGESTION_INDEX_BATCH_SIZE = 100;

export type IngestionStepOutcome =
  | { readonly disposition: "continue" }
  | { readonly disposition: "done"; readonly state: IngestionState };

/** The step the current state needs, or undefined when the workflow has nothing left to do. */
export function ingestionStepFor(
  state: IngestionState,
  authorityMode?: IngestionAuthorityMode,
): IngestionStep | undefined {
  if (state === "requested") return "policy";
  if (state === "policy_validated") return "store";
  if (state === "artifact_stored") return "extract";
  if (state === "extracted") return "chunk";
  if (state === "chunked") return "index";
  if (state === "indexed") return "coverage";
  if (state === "coverage_verified")
    return authorityMode === "trusted-external-observation" ? "observe" : "publish";
  if (state === "observation_recorded") return "publish";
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
    case "artifact_stored": {
      const bytes = await storedSource(ports, authorization, record);
      const durationMs = await ports.audioDuration?.(record.mediaType, bytes);
      const extraction = await extractIngestionSource(
        record.mediaType,
        bytes,
        ports.pdf,
        ports.transcription,
        durationMs,
        { tenantId: record.tenantId, principalId: record.principalId },
        {
          tenantId: record.tenantId,
          worldId: record.worldId,
          timelineId: record.timelineId,
          spaceId: record.spaceId,
        },
      );
      await ports.store.transition(authorization, envelope, {
        from: "artifact_stored",
        to: "extracted",
        extraction: {
          extractor: extraction.extractor,
          extractorVersion: extraction.extractorVersion,
          extractableCharacters: ingestionExtractableCharacters(extraction),
          ...(extraction.transcript === undefined ? {} : { transcript: extraction.transcript }),
        },
      });
      return { disposition: "continue" };
    }
    case "extracted": {
      // A voice memo is chunked only from its committed transcript, never another model call.
      const extraction: IngestionExtraction =
        record.extraction?.transcript === undefined
          ? await extractIngestionSource(
              record.mediaType,
              await storedSource(ports, authorization, record),
              ports.pdf,
            )
          : {
              extractor: record.extraction.extractor,
              extractorVersion: record.extraction.extractorVersion,
              transcript: record.extraction.transcript,
              pages: [
                {
                  bytes: utf8.encode(
                    record.extraction.transcript.map((word) => word.text).join(" "),
                  ),
                },
              ],
            };
      if (
        extraction.extractor !== record.extraction?.extractor ||
        extraction.extractorVersion !== record.extraction.extractorVersion
      )
        throw new Error(`ingestion request ${record.requestId} was extracted by another version`);
      const chunks = chunkIngestionExtraction(extraction).chunks.map((chunk, ordinal) => ({
        ...chunk,
        ordinal,
      }));
      await ports.store.transition(authorization, envelope, {
        from: "extracted",
        to: "chunked",
        chunks,
      });
      return { disposition: "continue" };
    }
    case "chunked": {
      let afterOrdinal = -1;
      for (;;) {
        const batch = await ports.store.pendingIndexChunks(authorization, envelope, afterOrdinal);
        if (batch.length === 0) break;
        await ports.enqueueIndex(batch.map((chunk) => ingestionIndexMessage(envelope, chunk)));
        afterOrdinal = batch[batch.length - 1]!.ordinal;
      }
      if ((await ports.store.pendingIndexChunks(authorization, envelope, -1)).length !== 0)
        throw new Error("ingestion is waiting for its index Queue deliveries");
      await ports.store.transition(authorization, envelope, { from: "chunked", to: "indexed" });
      return { disposition: "continue" };
    }
    case "indexed":
      await ports.store.transition(
        authorization,
        envelope,
        (await ports.store.coverageMet(authorization, envelope))
          ? { from: "indexed", to: "coverage_verified" }
          : { from: "indexed", to: "failed", step: "coverage", reason: "coverage" },
      );
      return { disposition: "continue" };
    case "coverage_verified": {
      if (record.authorityMode !== "trusted-external-observation") {
        await ports.store.transition(authorization, envelope, {
          from: "coverage_verified",
          to: "available",
        });
        return { disposition: "continue" };
      }
      if (ports.externalObservations === undefined)
        throw new Error("external observation ingestion is unavailable");
      const observation = await normalizeCapturedObservation(
        ports.externalObservations,
        authorization,
        record,
        await storedSource(ports, authorization, record),
      );
      await ports.store.transition(authorization, envelope, {
        from: "coverage_verified",
        to: "observation_recorded",
        observation,
      });
      return { disposition: "continue" };
    }
    case "observation_recorded": {
      if (record.observation === undefined || ports.externalObservations === undefined)
        throw new Error("recorded external observation is unavailable");
      const observationInterpretation = await interpretObservation(
        ports.externalObservations,
        record,
        record.observation,
      );
      await ports.store.transition(authorization, envelope, {
        from: "observation_recorded",
        to: "available",
        observationInterpretation,
      });
      return { disposition: "continue" };
    }
    case "available": {
      if (ports.graphExtraction !== undefined && !record.mediaType.startsWith("audio/")) {
        await ports.graphExtraction(record, async () => {
          const extraction = await extractIngestionSource(
            record.mediaType,
            await storedSource(ports, authorization, record),
            ports.pdf,
          );
          if (
            extraction.extractor !== record.extraction?.extractor ||
            extraction.extractorVersion !== record.extraction.extractorVersion
          )
            throw new Error("graph extraction provenance version mismatch");
          return extraction.pages.map(({ page, bytes }) => ({
            ...(page === undefined ? {} : { page }),
            text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          }));
        });
      }
      return { disposition: "done", state: record.state };
    }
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
  const artifactId = await ports.store.currentArtifactId(
    authorization,
    envelope,
    await requestArtifactId(record),
  );
  const locator = {
    tenantId: record.tenantId,
    worldId: record.worldId,
    timelineId: record.timelineId,
    partitionId: record.partitionId,
    spaceId: record.spaceId,
    artifactId,
  };
  // Stored already (another request, or an earlier attempt whose transition did not commit): reuse
  // it. A put would seal under a fresh nonce and write a new bucket object the row never references.
  try {
    const stored = await ports.artifacts.get(authorization, locator);
    if (!sameBytes(stored.bytes, bytes)) throw new ArtifactConflictError(artifactId);
    return stored.ref.artifactId;
  } catch (error) {
    if (!(error instanceof ArtifactNotFoundError)) throw error;
  }
  const ref = await ports.artifacts.put(authorization, {
    ...locator,
    bytes,
    mediaType:
      record.mediaType === "audio/ogg" || record.mediaType === "audio/mp4"
        ? record.mediaType
        : ingestionArtifactMediaType(bytes),
    privacyClass: record.privacyClass,
    // The declared retention is the request's; the bytes stay readable while any request cites them.
    retentionClass: "durable",
  });
  return ref.artifactId;
}

/** The stored source bytes the request cites. */
async function storedSource(
  ports: IngestionPorts,
  authorization: RuntimeAuthorizationContext,
  record: IngestionRequestRecord,
): Promise<Uint8Array> {
  if (record.artifactId === undefined)
    throw new Error(`ingestion request ${record.requestId} cites no artifact`);
  const stored = await ports.artifacts.get(authorization, {
    tenantId: record.tenantId,
    worldId: record.worldId,
    timelineId: record.timelineId,
    partitionId: record.partitionId,
    spaceId: record.spaceId,
    artifactId: record.artifactId,
  });
  return stored.bytes;
}

function requestArtifactId(record: IngestionRequestRecord): Promise<ArtifactId> {
  return ingestionArtifactId({
    sourceSha256Hex: record.sourceSha256,
    worldId: record.worldId,
    timelineId: record.timelineId,
    spaceId: record.spaceId,
    privacyClass: record.privacyClass,
  });
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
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
  const from = record.state;
  if (ingestionStepFor(from, record.authorityMode) !== step) return from;
  if (
    from === "observation_recorded" ||
    from === "available" ||
    from === "rejected" ||
    from === "failed" ||
    from === "superseded" ||
    from === "retired" ||
    from === "deleted"
  )
    return from;
  await ports.store.transition(
    authorization,
    envelope,
    step === "store"
      ? {
          from,
          to: "failed",
          step,
          artifactId: await ports.store.currentArtifactId(
            authorization,
            envelope,
            await requestArtifactId(record),
          ),
        }
      : {
          from,
          to: "failed",
          step,
          ...(step === "extract" &&
          (record.mediaType === "audio/ogg" || record.mediaType === "audio/mp4")
            ? { reason: "transcription_unavailable" as const }
            : {}),
        },
  );
  return (await readRequest(envelope, ports)).state;
}

/** States a run ends by settling: an end may be due for them, or their artifact may need erasing. */
const SETTLED_STATES: readonly IngestionState[] = [
  "available",
  "failed",
  "superseded",
  "retired",
  "deleted",
];

/**
 * The step every run ends with: moves each due end (deletion, supersession, retirement) and erases
 * the bucket object of each artifact tombstoned, the request's own included, so a replay after a
 * crash between the two erases it again. Answers the request's state after it; never writes `failed`.
 */
export async function settleIngestion(
  envelope: IngestionWorkflowEnvelope,
  ports: IngestionPorts,
): Promise<IngestionState> {
  const record = await readRequest(envelope, ports);
  if (!SETTLED_STATES.includes(record.state)) return record.state;
  const authorization = ingestionSystemAuthorization(envelope);
  const { state, tombstoned } = await ports.store.settle(authorization, envelope);
  for (const artifactId of tombstoned)
    await ports.artifacts.erase(authorization, {
      tenantId: record.tenantId,
      worldId: record.worldId,
      timelineId: record.timelineId,
      partitionId: record.partitionId,
      spaceId: record.spaceId,
      artifactId,
    });
  return state;
}

/** Retries after the first attempt of each step (issue decision). */
export const INGESTION_STEP_RETRIES = 3;
