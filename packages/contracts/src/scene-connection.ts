import {
  type BrowserScope,
  decodeBrowserScope,
  decodeEvidenceLabels,
  decodeObservationRequest,
  type InspectorEvidenceClass,
} from "./browser-protocol.js";
import {
  type CallerAuthentication,
  type CallerKind,
  decodeCallerAuthentication,
  decodeCallerKind,
} from "./caller.js";
import { decodeOpaqueId, type ObjectId, type WorldPersonaId } from "./ids.js";
import { PRIVACY_CATEGORIES, type PrivacyCategory } from "./privacy.js";
import type { AudienceInclusionReason } from "./scene-interactions.js";
import {
  decodeSceneConnectionMetadata,
  SCENE_PROTOCOL_VERSION,
  SceneCompatibilityError,
  type SceneConnectionMetadata,
} from "./scene-protocol.js";
import {
  type DisconnectReason,
  type RecoveryReason,
  validateAck,
  validateDescribeSpace,
  validateDisconnect,
  validatePerception,
  validatePerceptionAck,
  validatePerceptionGap,
  validatePresence,
  validateRecovery,
  validateResume,
  validateSpaceDescription,
  validateTicketRequest,
  validateTicketResponse,
  validateWhoIsHere,
  validateWhoIsHereResult,
} from "./scene-wire.generated.js";
import { decodeSceneWire } from "./scene-wire.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  literal,
  nonNegativeInteger,
  record,
  string,
  unsignedDecimal,
} from "./validation.js";
import type { WaterReading } from "./water-reading.js";

export const SCENE_PROTOCOL = "clockgrove.scene.v1";
/**
 * The scene stream's only credential: a connection ticket, carried as the subprotocol
 * `clockgrove.ticket.<ticket>` next to `SCENE_PROTOCOL`, since a browser cannot set headers on a
 * WebSocket. Never a URL parameter, never the token itself.
 */
export const SCENE_TICKET_PREFIX = "clockgrove.ticket.";

/** `POST` with `Authorization: Bearer <token>` and a `BrowserScope` body; answers a `ConnectionTicket`. */
export const CONNECTION_TICKET_ROUTE = "/v1/connection-tickets";

/**
 * A ticket's longest life. Engineering decision: long enough to open one WebSocket right after the
 * exchange, as the gateway-to-owner join assertion's 30 s window; never longer than the token's own.
 */
export const CONNECTION_TICKET_LIFETIME_MS = 30_000;

/**
 * The answer to a ticket exchange: an opaque ticket for one scope, and when it stops opening one.
 * A client measures the remaining life from `expiresInMs` and its own monotonic clock from when it
 * sent the exchange, never by comparing `expiresAt` with its device clock, which may be skewed.
 */
export interface ConnectionTicket {
  readonly ticket: string;
  /** Epoch milliseconds, on the server's clock. */
  readonly expiresAt: number;
  /** Milliseconds the ticket had left when the server issued it. */
  readonly expiresInMs: number;
  /** Milliseconds until authentication expires, when the server closes the socket. */
  readonly authenticationExpiresInMs: number;
}

/**
 * `POST` with `Authorization: Bearer <token>` of an identity already linked to a principal, and a
 * body `{ tenantId, worldId, timelineId, spaceId, token }` naming a world and a second token from a
 * trusted issuer. The bearer's membership of that world must hold the `runtime:identity-link` grant,
 * which no role holds by default (403 `authorization_refused` otherwise). Links the second token's
 * (issuer, subject) to the same principal, recording who linked it and when, so a change of
 * provider does not create a new person.
 */
export const IDENTITY_LINK_ROUTE = "/v1/identity-links";

export function decodeConnectionTicketRequest(value: unknown): BrowserScope {
  const { tenantId, worldId, timelineId, spaceId } = decodeSceneWire<BrowserScope>(
    validateTicketRequest,
    value,
    "scope",
  );
  return { tenantId, worldId, timelineId, spaceId };
}

export function decodeConnectionTicket(value: unknown, path = "ticket"): ConnectionTicket {
  const { ticket, expiresAt, expiresInMs, authenticationExpiresInMs } =
    decodeSceneWire<ConnectionTicket>(validateTicketResponse, value, path);
  return { ticket, expiresAt, expiresInMs, authenticationExpiresInMs };
}

/**
 * Interest a join requests beyond the camera's space (the audience `spaceId`). The server decides
 * on every read which of it the principal's current grants and privacy ceiling allow.
 */
export interface SceneInterest {
  readonly selection: ObjectId | null;
  readonly conversation: boolean;
  readonly operator: boolean;
}
export const NO_SCENE_INTEREST: SceneInterest = Object.freeze({
  selection: null,
  conversation: false,
  operator: false,
});

/** Authorized connection scope, distinct from the projection's audience hash descriptor. */
export interface SceneConnectionAudience extends BrowserScope {
  readonly privacyClass: "public_scene";
  readonly interest: SceneInterest;
}

export function decodeSceneInterest(value: unknown, path = "interest"): SceneInterest {
  const v = record(value, path);
  exactKeys(v, ["selection", "conversation", "operator"], [], path);
  if (typeof v.conversation !== "boolean")
    throw new ContractDecodeError(`${path}.conversation`, "expected boolean");
  if (typeof v.operator !== "boolean")
    throw new ContractDecodeError(`${path}.operator`, "expected boolean");
  return {
    selection:
      v.selection === null ? null : decodeOpaqueId(v.selection, "ObjectId", `${path}.selection`),
    conversation: v.conversation,
    operator: v.operator,
  };
}

/** The operator inspector's safe connection metadata plus the authorized audience. */
export interface SceneConnectionView extends SceneConnectionMetadata {
  readonly audience: SceneConnectionAudience;
}

/** An authenticated socket and its delivery state, retained across hibernation. */
export interface SceneConnectionAttachment extends SceneConnectionView {
  /**
   * The decided audience hash of `acknowledgedRevision`'s frame, when the server knew it. After
   * memory loss it alone tells a restored cursor's audience from the current one.
   */
  readonly acknowledgedAudienceHash?: string;
  /** Last scanned position on this socket, retained while the owner hibernates. */
  readonly perceptionCursor?: string;
  /**
   * The page sent through `perceptionCursor` stopped at the outstanding limit with more records
   * to read. After memory loss only its acknowledgement resumes the feed.
   */
  readonly morePerceptions?: true;
  /** One resident's last presence cut, used only to compare after hibernation. */
  readonly presence?: {
    readonly id: string;
    readonly spaceId: string;
    readonly lastAction: number;
    readonly status: "active" | "away";
    readonly subscription: "none" | "hidden" | "visible";
  };
  /**
   * Epoch milliseconds since a publication turn first found this connection's frame ledger full
   * without an acknowledgement since. Kept here so a stall outlives the owner's memory loss.
   */
  readonly stalledSince?: number;
  /** The joining Caller's kind and how it was authenticated. */
  readonly callerKind: CallerKind;
  readonly authentication: CallerAuthentication;
  /** A free-text safety rule refused the joining Caller's Talk: its cards offer no Talk. */
  readonly talkRefused?: true;
}

export function decodeSceneConnectionAudience(
  value: unknown,
  path = "audience",
): SceneConnectionAudience {
  const v = record(value, path);
  exactKeys(
    v,
    ["tenantId", "worldId", "timelineId", "spaceId", "privacyClass", "interest"],
    [],
    path,
  );
  return {
    ...decodeBrowserScope({
      tenantId: v.tenantId,
      worldId: v.worldId,
      timelineId: v.timelineId,
      spaceId: v.spaceId,
    }),
    privacyClass: literal(v.privacyClass, ["public_scene"], `${path}.privacyClass`),
    interest: decodeSceneInterest(v.interest, `${path}.interest`),
  };
}

function decodePresenceHint(value: unknown, path: string) {
  const v = record(value, path);
  exactKeys(v, ["id", "spaceId", "lastAction", "status", "subscription"], [], path);
  return {
    id: string(v.id, `${path}.id`),
    spaceId: string(v.spaceId, `${path}.spaceId`),
    lastAction: nonNegativeInteger(v.lastAction, `${path}.lastAction`),
    status: literal(v.status, ["active", "away"] as const, `${path}.status`),
    subscription: literal(
      v.subscription,
      ["none", "hidden", "visible"] as const,
      `${path}.subscription`,
    ),
  };
}

export function decodeSceneConnectionAttachment(
  value: unknown,
  path = "attachment",
): SceneConnectionAttachment {
  const v = record(value, path);
  exactKeys(
    v,
    [
      "principalId",
      "audience",
      "acknowledgedRevision",
      "connectionVersion",
      "callerKind",
      "authentication",
    ],
    [
      "acknowledgedAudienceHash",
      "perceptionCursor",
      "morePerceptions",
      "presence",
      "stalledSince",
      "talkRefused",
    ],
    path,
  );
  const {
    audience,
    acknowledgedAudienceHash,
    perceptionCursor,
    morePerceptions,
    presence,
    stalledSince,
    callerKind,
    authentication,
    talkRefused,
    ...metadata
  } = v;
  if (morePerceptions !== undefined && morePerceptions !== true)
    throw new ContractDecodeError(`${path}.morePerceptions`, "expected true when present");
  if (talkRefused !== undefined && talkRefused !== true)
    throw new ContractDecodeError(`${path}.talkRefused`, "expected true when present");
  if (
    stalledSince !== undefined &&
    (typeof stalledSince !== "number" || !Number.isSafeInteger(stalledSince) || stalledSince < 0)
  )
    throw new ContractDecodeError(`${path}.stalledSince`, "expected non-negative safe integer");
  return {
    ...decodeSceneConnectionMetadata(metadata, path),
    audience: decodeSceneConnectionAudience(audience, `${path}.audience`),
    ...(acknowledgedAudienceHash === undefined
      ? {}
      : {
          acknowledgedAudienceHash: string(
            acknowledgedAudienceHash,
            `${path}.acknowledgedAudienceHash`,
          ),
        }),
    ...(perceptionCursor === undefined
      ? {}
      : { perceptionCursor: string(perceptionCursor, `${path}.perceptionCursor`) }),
    ...(morePerceptions === undefined ? {} : { morePerceptions: true as const }),
    ...(presence === undefined
      ? {}
      : { presence: decodePresenceHint(presence, `${path}.presence`) }),
    ...(stalledSince === undefined ? {} : { stalledSince }),
    callerKind: decodeCallerKind(callerKind, `${path}.callerKind`),
    authentication: decodeCallerAuthentication(authentication, `${path}.authentication`),
    ...(talkRefused === undefined ? {} : { talkRefused: true as const }),
  };
}

export interface SceneResumeControl {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "resume";
  readonly lastAppliedRevision: bigint | null;
  readonly lastPerceptionCursor?: string;
}

export interface SceneAcknowledgementControl {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "ack";
  readonly revision: bigint;
  readonly connectionVersion: number;
}

export type SceneRecoveryReason = RecoveryReason;
export type SceneDisconnectReason = DisconnectReason;

export interface SceneRecoveryControl {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "recovery";
  readonly reason: SceneRecoveryReason;
}

export interface SceneDisconnectControl {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "disconnect";
  readonly reason: SceneDisconnectReason;
}

export interface ScenePerceptionAck {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "perception_ack";
  readonly cursor: string;
}

export interface SceneDescribeSpace {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "describe_space";
}

export interface SceneWhoIsHere {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "who_is_here";
}

export type ScenePresenceActor =
  | { readonly kind: "inhabitant"; readonly id: string; readonly name: string }
  | {
      readonly kind: "visitor";
      readonly id: string;
      readonly name: string;
      readonly status: "active" | "away";
      readonly idleMs: number;
    };

export interface SceneWhoIsHereResult {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "who_is_here_result";
  readonly actors: readonly ScenePresenceActor[];
}

export interface ScenePresence {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "presence";
  readonly kind: "visitor";
  readonly id: string;
  readonly name: string;
  readonly event: "arrived" | "left" | "away" | "back";
}

type PerceptionFrame<Time> = {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "perception";
  readonly cursor: string;
  readonly resolverVersion: string;
  readonly reasonCode: AudienceInclusionReason;
  readonly modality: "sight" | "sound" | "smell" | "touch" | "social" | "system" | "interpreted";
  readonly simulationTime: Time;
  readonly spaceId: string;
  readonly description: string;
} & (
  | {
      readonly detailLevel: "full";
      readonly actorId?: string;
      readonly targetId?: string;
      /** Only for a sound change caused by this listener. */
      readonly hearingCause?: { readonly act: string; readonly commandId: string };
      readonly waterLevels?: readonly WaterReading[];
      readonly speech?: {
        readonly kind: "say" | "emote" | "whisper";
        readonly speakerPersonaId: WorldPersonaId;
        readonly text: string;
      };
      readonly media?: {
        readonly kind: "recording" | "photograph" | "film";
        readonly text: string;
        readonly assetId?: string;
      };
    }
  | { readonly detailLevel: "reduced" }
);

export type ScenePerception = PerceptionFrame<bigint>;

export interface ScenePerceptionGap {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "perception_gap";
}

export interface SceneSpaceDescription {
  readonly protocolVersion: typeof SCENE_PROTOCOL_VERSION;
  readonly type: "space_description";
  readonly spaceId: string;
  readonly name: string;
  readonly description: string;
  readonly proper?: true;
  readonly article?: string;
  readonly exits: readonly {
    readonly name: string;
    readonly to?: string;
    readonly destination?: string;
    readonly destinationProper?: true;
    readonly destinationArticle?: string;
  }[];
  readonly entities: readonly {
    readonly id: string;
    readonly name: string;
    readonly proper?: true;
    readonly article?: string;
    readonly description: string;
    readonly visibleState: readonly string[];
  }[];
}

export type SceneClientControl =
  | SceneResumeControl
  | SceneAcknowledgementControl
  | ScenePerceptionAck
  | SceneWhoIsHere
  | SceneDescribeSpace;
export type SceneServerControl =
  | SceneRecoveryControl
  | SceneDisconnectControl
  | ScenePerception
  | ScenePerceptionGap
  | SceneWhoIsHereResult
  | ScenePresence
  | SceneSpaceDescription;
export type SceneConnectionControl = SceneClientControl | SceneServerControl;

export function decodeSceneConnectionControl(
  value: unknown,
  path = "control",
): SceneConnectionControl {
  const v = record(value, path);
  if (v.protocolVersion !== SCENE_PROTOCOL_VERSION) {
    throw new SceneCompatibilityError(
      "unsupported_protocol_version",
      v.protocolVersion,
      SCENE_PROTOCOL_VERSION,
      `${path}.protocolVersion`,
    );
  }
  const protocolVersion = SCENE_PROTOCOL_VERSION;
  // SDK callers and the encoder may already hold a decoded control. JSON only carries strings.
  switch (v.type) {
    case "resume": {
      const wire =
        typeof v.lastAppliedRevision === "bigint"
          ? { ...v, lastAppliedRevision: v.lastAppliedRevision.toString() }
          : v;
      const { lastAppliedRevision, lastPerceptionCursor } = decodeSceneWire<{
        lastAppliedRevision: string | null;
        lastPerceptionCursor?: string;
      }>(validateResume, wire, path);
      return {
        protocolVersion,
        type: v.type,
        lastAppliedRevision: lastAppliedRevision === null ? null : BigInt(lastAppliedRevision),
        ...(lastPerceptionCursor === undefined ? {} : { lastPerceptionCursor }),
      };
    }
    case "ack": {
      const wire = typeof v.revision === "bigint" ? { ...v, revision: v.revision.toString() } : v;
      const { revision, connectionVersion } = decodeSceneWire<{
        revision: string;
        connectionVersion: number;
      }>(validateAck, wire, path);
      return { protocolVersion, type: v.type, revision: BigInt(revision), connectionVersion };
    }
    case "perception_ack":
      return decodeSceneWire<ScenePerceptionAck>(validatePerceptionAck, v, path);
    case "who_is_here":
      return decodeSceneWire<SceneWhoIsHere>(validateWhoIsHere, v, path);
    case "who_is_here_result":
      return decodeSceneWire<SceneWhoIsHereResult>(validateWhoIsHereResult, v, path);
    case "presence":
      return decodeSceneWire<ScenePresence>(validatePresence, v, path);
    case "describe_space":
      return decodeSceneWire<SceneDescribeSpace>(validateDescribeSpace, v, path);
    case "perception_gap":
      return decodeSceneWire<ScenePerceptionGap>(validatePerceptionGap, v, path);
    case "space_description":
      return decodeSceneWire<SceneSpaceDescription>(validateSpaceDescription, v, path);
    case "perception": {
      const wire =
        typeof v.simulationTime === "bigint"
          ? { ...v, simulationTime: v.simulationTime.toString() }
          : v;
      const frame = decodeSceneWire<PerceptionFrame<string>>(validatePerception, wire, path);
      // JSON Schema counts code points. The scene protocol caps captions in UTF-16 units.
      if (frame.description.length > 4096)
        throw new ContractDecodeError(`${path}.description`, "expected at most 4096 UTF-16 units");
      if (frame.detailLevel === "full" && frame.speech && frame.speech.text.length > 512)
        throw new ContractDecodeError(`${path}.speech.text`, "expected at most 512 UTF-16 units");
      if (frame.detailLevel === "full" && frame.media && frame.media.text.length > 4000)
        throw new ContractDecodeError(`${path}.media.text`, "expected at most 4000 UTF-16 units");
      return { ...frame, simulationTime: BigInt(frame.simulationTime) };
    }
    case "recovery": {
      const { reason } = decodeSceneWire<SceneRecoveryControl>(validateRecovery, v, path);
      return { protocolVersion, type: v.type, reason };
    }
    case "disconnect": {
      const { reason } = decodeSceneWire<SceneDisconnectControl>(validateDisconnect, v, path);
      return { protocolVersion, type: v.type, reason };
    }
    default:
      throw new ContractDecodeError(`${path}.type`, "unsupported connection control");
  }
}

export function decodeSceneClientControl(value: unknown): SceneClientControl {
  const control = decodeSceneConnectionControl(value);
  if (
    control.type === "resume" ||
    control.type === "ack" ||
    control.type === "who_is_here" ||
    control.type === "describe_space" ||
    control.type === "perception_ack"
  )
    return control;
  throw new ContractDecodeError("control.type", "expected a client control");
}

export function decodeSceneServerControl(value: unknown): SceneServerControl {
  const control = decodeSceneConnectionControl(value);
  if (
    control.type === "recovery" ||
    control.type === "disconnect" ||
    control.type === "perception" ||
    control.type === "who_is_here_result" ||
    control.type === "presence" ||
    control.type === "space_description" ||
    control.type === "perception_gap"
  )
    return control;
  throw new ContractDecodeError("control.type", "expected a server control");
}

export function parseSceneClientControl(wire: string): SceneClientControl {
  let value: unknown;
  try {
    value = JSON.parse(wire);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ContractDecodeError("control", "invalid JSON");
  }
  return decodeSceneClientControl(value);
}

export function encodeSceneConnectionControl(value: SceneConnectionControl): string {
  return JSON.stringify(decodeSceneConnectionControl(value), (_key, item: unknown) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

/**
 * The viewer's own view traced (issue 819): client view → audience decision → projection
 * revision. The request is the scope and interest the client joined with; the server decides it now,
 * under the caller's current grants and ceiling, exactly as a scene read does.
 */
export interface ClientViewTraceRequest extends BrowserScope {
  readonly version: 1;
  readonly interest: SceneInterest;
}
export function decodeClientViewTraceRequest(value: unknown): ClientViewTraceRequest {
  const v = record(value, "viewTrace");
  exactKeys(
    v,
    ["version", "tenantId", "worldId", "timelineId", "spaceId", "interest"],
    [],
    "viewTrace",
  );
  const { interest, ...scope } = v;
  return { ...decodeObservationRequest(scope), interest: decodeSceneInterest(interest) };
}

/** The audience decision is decided per request and never recorded; the revision is journal truth. */
export const CLIENT_VIEW_EVIDENCE = Object.freeze({
  audience: "transient",
  projection: "canonical",
} as const satisfies Record<string, InspectorEvidenceClass>);

export const CLIENT_VIEW_VIEWERS = ["space", "selection", "conversation", "operator"] as const;
/** One viewer path of the kernel audience resolver: why that part of the view is in or out. */
export interface ClientViewAudienceReason {
  readonly viewer: (typeof CLIENT_VIEW_VIEWERS)[number];
  readonly outcome: "included" | "excluded";
  readonly code: string;
  readonly detailLevel: string;
}
export interface ClientViewTrace extends BrowserScope {
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly evidence: typeof CLIENT_VIEW_EVIDENCE;
  readonly requested: SceneInterest;
  /** The decided audience; `hash` is the `audienceHash` of the frames this view receives. */
  readonly audience: {
    readonly privacyCategories: readonly PrivacyCategory[];
    readonly interest: SceneInterest;
    readonly hash: string;
    readonly reasons: readonly ClientViewAudienceReason[];
  };
  readonly projection: { readonly revision: string; readonly simulationTime: string };
}
export function decodeClientViewTrace(value: unknown): ClientViewTrace {
  const v = record(value, "viewTrace");
  exactKeys(
    v,
    [
      "version",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "privacyClass",
      "evidence",
      "requested",
      "audience",
      "projection",
    ],
    [],
    "viewTrace",
  );
  const scope = decodeObservationRequest({
    version: v.version,
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  });
  const a = record(v.audience, "viewTrace.audience");
  exactKeys(a, ["privacyCategories", "interest", "hash", "reasons"], [], "viewTrace.audience");
  const p = record(v.projection, "viewTrace.projection");
  exactKeys(p, ["revision", "simulationTime"], [], "viewTrace.projection");
  return {
    ...scope,
    privacyClass: literal(v.privacyClass, ["public_scene"], "viewTrace.privacyClass"),
    evidence: decodeEvidenceLabels(v.evidence, CLIENT_VIEW_EVIDENCE, "viewTrace.evidence"),
    requested: decodeSceneInterest(v.requested, "viewTrace.requested"),
    audience: {
      privacyCategories: array(
        a.privacyCategories,
        "viewTrace.audience.privacyCategories",
        (c, path) => literal(c, PRIVACY_CATEGORIES, path),
      ),
      interest: decodeSceneInterest(a.interest, "viewTrace.audience.interest"),
      hash: string(a.hash, "viewTrace.audience.hash"),
      reasons: array(a.reasons, "viewTrace.audience.reasons", (item, path) => {
        const r = record(item, path);
        exactKeys(r, ["viewer", "outcome", "code", "detailLevel"], [], path);
        return {
          viewer: literal(r.viewer, CLIENT_VIEW_VIEWERS, `${path}.viewer`),
          outcome: literal(r.outcome, ["included", "excluded"], `${path}.outcome`),
          code: string(r.code, `${path}.code`),
          detailLevel: string(r.detailLevel, `${path}.detailLevel`),
        };
      }),
    },
    projection: {
      revision: unsignedDecimal(p.revision, "viewTrace.projection.revision").toString(),
      simulationTime: unsignedDecimal(
        p.simulationTime,
        "viewTrace.projection.simulationTime",
      ).toString(),
    },
  };
}
