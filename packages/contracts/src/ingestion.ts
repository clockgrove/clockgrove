import {
  decodeOpaqueId,
  type SpaceId,
  type TenantId,
  type TimelineId,
  type WorldId,
} from "./ids.js";
import { decodePrivacyCategory, type PrivacyCategory } from "./privacy.js";
import {
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  literalVersion,
  record,
} from "./validation.js";

export const INGESTION_MEDIA_TYPES = [
  "text/plain",
  "text/markdown",
  "application/pdf",
  "audio/ogg",
  "audio/mp4",
] as const;
export const INGESTION_AUTHORITY_MODES = [
  "unverified-artifact",
  "participant-testimony",
  "actor-directed-message",
  "creator-reference",
  "trusted-external-observation",
] as const;
/** Modes that need `runtime:world-operate` held explicitly by the requester. */
export const OPERATOR_AUTHORITY_MODES = [
  "creator-reference",
  "trusted-external-observation",
] as const;
export const INGESTION_STATES = [
  "requested",
  "policy_validated",
  "artifact_stored",
  "extracted",
  "chunked",
  "indexed",
  "coverage_verified",
  "observation_recorded",
  "available",
  "rejected",
  "failed",
  "superseded",
  "retired",
  "deleted",
] as const;
export const INGESTION_STEPS = [
  "policy",
  "store",
  "extract",
  "chunk",
  "index",
  "coverage",
  "observe",
  "publish",
  "graph-extract",
] as const;
/** Typed failure beyond its step: insufficient coverage, or an exhausted transcription route. */
export const INGESTION_FAILURE_REASONS = ["coverage", "transcription_unavailable"] as const;
/** Issue decision (#545): a chunk holds at most 2,000 characters (code points). */
export const INGESTION_CHUNK_MAX_CHARACTERS = 2_000;
/** Voice memo policy, issue #546: ten minutes per source, thirty seconds per span. */
export const INGESTION_AUDIO_MAX_DURATION_MS = 600_000;
export const INGESTION_AUDIO_CHUNK_MAX_DURATION_MS = 30_000;

/** An otherwise valid voice memo exceeds the duration policy. */
export class IngestionAudioTooLongError extends Error {
  constructor() {
    super("audio exceeds 600000 milliseconds");
    this.name = "IngestionAudioTooLongError";
  }
}
/**
 * Issue decision (#545): the policy's coverage floor. A source whose chunks cover less than this share
 * of its extractable (non-whitespace) characters ends `failed` with reason `coverage`.
 * `clockgrove.ingestion_coverage_met` enforces the same number.
 */
export const INGESTION_COVERAGE_FLOOR = 0.95;
export const INGESTION_REJECTION_REASONS = [
  "ingest_grant_not_held",
  "privacy_class_not_granted",
  "authority_mode_not_granted",
  "target_scope_not_readable",
  "world_source_limit_reached",
] as const;
export const INGESTION_RETENTIONS = ["durable", "ephemeral"] as const;
export const INGESTION_REFRESH_POLICIES = ["none", "supersede"] as const;
/** 20 MiB of decoded source bytes. */
export const INGESTION_MAX_SOURCE_BYTES = 20_971_520;
/**
 * The largest request body the route reads: the base64 of a 20 MiB source plus 64 KiB for the rest of
 * the JSON envelope (every other field is bounded far below that).
 */
export const INGESTION_MAX_REQUEST_BYTES = Math.ceil(INGESTION_MAX_SOURCE_BYTES / 3) * 4 + 65_536;
export const INGESTION_MAX_LIVE_SOURCES_PER_WORLD = 1_000;
export const INGESTION_MAX_TARGET_SPACES = 16;
export const INGESTION_MAX_CLIENT_KEY_LENGTH = 128;

/** Version of the ingestion source's lexical search projection. */
export const INGESTION_INDEX_VERSION = 1;

export type IngestionMediaType = (typeof INGESTION_MEDIA_TYPES)[number];
export type IngestionAuthorityMode = (typeof INGESTION_AUTHORITY_MODES)[number];
export type IngestionState = (typeof INGESTION_STATES)[number];
export type IngestionStep = (typeof INGESTION_STEPS)[number];
export type IngestionRejectionReason = (typeof INGESTION_REJECTION_REASONS)[number];
export type IngestionFailureReason = (typeof INGESTION_FAILURE_REASONS)[number];
export type IngestionRetention = (typeof INGESTION_RETENTIONS)[number];
export type IngestionRefreshPolicy = (typeof INGESTION_REFRESH_POLICIES)[number];

export interface IngestionRequestInput {
  readonly scope: {
    readonly tenantId: TenantId;
    readonly worldId: WorldId;
    readonly timelineId: TimelineId;
    readonly spaceId: SpaceId;
  };
  /** 1..16 distinct spaces, or none when targetWorld is true, sorted in UTF-8 byte order. */
  readonly targetSpaceIds: readonly SpaceId[];
  readonly targetWorld?: boolean;
  readonly privacyClass: PrivacyCategory;
  readonly authorityMode: IngestionAuthorityMode;
  readonly retention: IngestionRetention;
  readonly refresh: IngestionRefreshPolicy;
  readonly clientRequestKey: string;
  readonly mediaType: IngestionMediaType;
  readonly source: Uint8Array;
}

/** The declared media type is not accepted, or the bytes are not of that type. */
export class IngestionMediaTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestionMediaTypeError";
  }
}

/** The decoded source is larger than `INGESTION_MAX_SOURCE_BYTES`. */
export class IngestionSourceTooLargeError extends Error {
  constructor() {
    super(`source exceeds ${INGESTION_MAX_SOURCE_BYTES} bytes`);
    this.name = "IngestionSourceTooLargeError";
  }
}

const REQUEST_FIELDS = [
  "version",
  "tenantId",
  "worldId",
  "timelineId",
  "spaceId",
  "targetSpaceIds",
  "privacyClass",
  "authorityMode",
  "retention",
  "refresh",
  "clientRequestKey",
  "source",
] as const;
const MAX_BASE64_LENGTH = Math.ceil(INGESTION_MAX_SOURCE_BYTES / 3) * 4;
const NOT_BASE64 = /[^A-Za-z0-9+/=]/u;
const CLIENT_KEY = new RegExp(`^[A-Za-z0-9._:-]{1,${INGESTION_MAX_CLIENT_KEY_LENGTH}}$`, "u");
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];
const utf8 = new TextEncoder();

export function decodeIngestionRequest(value: unknown): IngestionRequestInput {
  const path = "ingestionRequest";
  const input = record(value, path);
  exactKeys(input, REQUEST_FIELDS, ["targetWorld"], path);
  if (input.targetWorld !== undefined && typeof input.targetWorld !== "boolean")
    throw new ContractDecodeError(`${path}.targetWorld`, "expected a boolean");
  const targetWorld = input.targetWorld === true;
  literalVersion(input.version, 1, `${path}.version`);
  const privacyClass = decodePrivacyCategory(input.privacyClass, `${path}.privacyClass`);
  if (privacyClass === "credential")
    throw new ContractDecodeError(`${path}.privacyClass`, "credential sources are refused");
  // The artifact store keeps public_scene bytes unencrypted; every ingested source is sealed.
  if (privacyClass === "public_scene")
    throw new ContractDecodeError(`${path}.privacyClass`, "public_scene sources are refused");
  if (typeof input.clientRequestKey !== "string" || !CLIENT_KEY.test(input.clientRequestKey))
    throw new ContractDecodeError(`${path}.clientRequestKey`, "expected 1-128 of [A-Za-z0-9._:-]");
  const source = decodeSource(input.source, `${path}.source`);
  return freeze({
    scope: freeze({
      tenantId: decodeOpaqueId(input.tenantId, "TenantId", `${path}.tenantId`),
      worldId: decodeOpaqueId(input.worldId, "WorldId", `${path}.worldId`),
      timelineId: decodeOpaqueId(input.timelineId, "TimelineId", `${path}.timelineId`),
      spaceId: decodeOpaqueId(input.spaceId, "SpaceId", `${path}.spaceId`),
    }),
    targetSpaceIds: decodeTargetSpaces(input.targetSpaceIds, `${path}.targetSpaceIds`, targetWorld),
    targetWorld,
    privacyClass,
    authorityMode: literal(input.authorityMode, INGESTION_AUTHORITY_MODES, `${path}.authorityMode`),
    retention: literal(input.retention, INGESTION_RETENTIONS, `${path}.retention`),
    refresh: literal(input.refresh, INGESTION_REFRESH_POLICIES, `${path}.refresh`),
    clientRequestKey: input.clientRequestKey,
    mediaType: source.mediaType,
    source: source.bytes,
  });
}

function decodeTargetSpaces(value: unknown, path: string, world: boolean): readonly SpaceId[] {
  if (world) {
    if (!Array.isArray(value) || value.length !== 0)
      throw new ContractDecodeError(path, "world targets require no space targets");
    return Object.freeze([]);
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > INGESTION_MAX_TARGET_SPACES)
    throw new ContractDecodeError(path, `expected 1-${INGESTION_MAX_TARGET_SPACES} space IDs`);
  const ids = value.map((item, index) => decodeOpaqueId(item, "SpaceId", `${path}[${index}]`));
  if (new Set(ids).size !== ids.length) throw new ContractDecodeError(path, "duplicate space ID");
  return Object.freeze([...ids].sort(compareUtf8));
}

function compareUtf8(left: string, right: string): number {
  const a = utf8.encode(left);
  const b = utf8.encode(right);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = (a[index] as number) - (b[index] as number);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function decodeSource(
  value: unknown,
  path: string,
): { readonly mediaType: IngestionMediaType; readonly bytes: Uint8Array } {
  const input = record(value, path);
  exactKeys(input, ["mediaType", "contentBase64"], [], path);
  const mediaType = INGESTION_MEDIA_TYPES.find((type) => type === input.mediaType);
  if (mediaType === undefined) throw new IngestionMediaTypeError("unsupported media type");
  const bytes = decodeBase64(input.contentBase64, `${path}.contentBase64`);
  checkMediaContent(mediaType, bytes);
  return { mediaType, bytes };
}

function decodeBase64(value: unknown, path: string): Uint8Array {
  if (typeof value !== "string") throw new ContractDecodeError(path, "expected a base64 string");
  if (value.length > MAX_BASE64_LENGTH) throw new IngestionSourceTooLargeError();
  if (!isCanonicalBase64(value))
    throw new ContractDecodeError(path, "expected non-empty canonical base64");
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const length = (value.length / 4) * 3 - padding;
  if (length > INGESTION_MAX_SOURCE_BYTES) throw new IngestionSourceTooLargeError();
  // The platform's `atob`, one 64 KiB slice at a time: no binary string of the whole source is
  // held beside the base64 and the result.
  const bytes = new Uint8Array(length);
  let out = 0;
  for (let index = 0; index < value.length; index += BASE64_DECODE_SLICE) {
    const binary = atob(value.slice(index, index + BASE64_DECODE_SLICE));
    for (let at = 0; at < binary.length; at += 1) bytes[out++] = binary.charCodeAt(at);
  }
  return bytes;
}

/** A multiple of 4, so each slice is whole base64 and only the last one carries padding. */
const BASE64_DECODE_SLICE = 65_536;

/** Linear check: a backtracking pattern overflows the stack on a 27 MB string. */
function isCanonicalBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0 || NOT_BASE64.test(value)) return false;
  const padding = value.indexOf("=");
  return (
    padding === -1 ||
    (padding >= value.length - 2 && value.endsWith("=".repeat(value.length - padding)))
  );
}

const UTF8_CHECK_SLICE = 65_536;

function checkMediaContent(mediaType: IngestionMediaType, bytes: Uint8Array): void {
  // The runtime's maintained audio parser validates container, codec and duration before recording.
  if (mediaType === "audio/ogg" || mediaType === "audio/mp4") return;
  if (mediaType === "application/pdf") {
    if (!PDF_MAGIC.every((byte, index) => bytes[index] === byte))
      throw new IngestionMediaTypeError("PDF source must start with %PDF-");
    return;
  }
  // Checked in 64 KiB slices, so no string of the whole source is ever held.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (let offset = 0; offset < bytes.length; offset += UTF8_CHECK_SLICE)
      decoder.decode(bytes.subarray(offset, offset + UTF8_CHECK_SLICE), { stream: true });
    decoder.decode();
  } catch {
    throw new IngestionMediaTypeError("text source must be valid UTF-8");
  }
}

/** `POST /v1/runtime/ingestion/deletions`: the requester's order to delete one of its sources. */
export interface IngestionDeletionRequestInput {
  readonly scope: IngestionRequestInput["scope"];
  readonly requestId: string;
}

const DELETION_FIELDS = ["version", "tenantId", "worldId", "timelineId", "spaceId", "requestId"];
const REQUEST_ID = /^ingestion:[0-9a-f]{64}$/u;

export function decodeIngestionDeletion(value: unknown): IngestionDeletionRequestInput {
  const path = "ingestionDeletion";
  const input = record(value, path);
  exactKeys(input, DELETION_FIELDS, [], path);
  literalVersion(input.version, 1, `${path}.version`);
  if (typeof input.requestId !== "string" || !REQUEST_ID.test(input.requestId))
    throw new ContractDecodeError(`${path}.requestId`, "expected an ingestion request ID");
  return freeze({
    scope: freeze({
      tenantId: decodeOpaqueId(input.tenantId, "TenantId", `${path}.tenantId`),
      worldId: decodeOpaqueId(input.worldId, "WorldId", `${path}.worldId`),
      timelineId: decodeOpaqueId(input.timelineId, "TimelineId", `${path}.timelineId`),
      spaceId: decodeOpaqueId(input.spaceId, "SpaceId", `${path}.spaceId`),
    }),
    requestId: input.requestId,
  });
}
