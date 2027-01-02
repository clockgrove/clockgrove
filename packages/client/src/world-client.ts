import {
  type AuthoringWorkflowRequest,
  type AuthoringWorkflowView,
  type BrowserScope,
  type ClientForm,
  type ClientPresents,
  type ClientViewTrace,
  type ClientViewTraceRequest,
  COMMAND_RECEIPT_STATUSES,
  type CommandId,
  decodeActorMuteReadView,
  decodeAuthoringWorkflowView,
  decodeBrowserScope,
  decodeCanonicalNode,
  decodeClientViewTrace,
  decodeConversationList,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeDeliveryConsentView,
  decodeEcologyObservation,
  decodeEntitySelection,
  decodeFlashback,
  decodeFlashbackMarks,
  decodeFollowDisposition,
  decodeGiftReceipt,
  decodeInfluenceReceipt,
  decodeNotebookPage,
  decodeOfferChoice,
  decodeOfferList,
  record as decodeRecord,
  decodeRecordedWhy,
  decodeResidentBeliefs,
  decodeResidentHistory,
  decodeSayReceipt,
  decodeSettingsView,
  decodeTalkReceipt,
  decodeTalkStreamFrame,
  decodeTurnStatus,
  decodeVisitorMap,
  decodeWorldAwaySummary,
  decodeWorldDirectory,
  decodeWorldReadiness,
  decodeWorldStatus,
  type EcologyObservation,
  type EntitySelection,
  type EntitySelectionRequest,
  type EventId,
  encodeCanonicalNode,
  type Flashback,
  type FlashbackMarks,
  type FlashbackMarksRequest,
  type FlashbackRequest,
  type FollowDisposition,
  type GiftReceipt,
  type InfluenceReceipt,
  type LivingPose,
  livingAnswers,
  livingContent,
  type NotebookPage,
  nonNegativeInteger,
  type ObjectId,
  type RecordedWhy,
  type RecordedWhyRequest,
  type ResidentHistoryRequest,
  type SayReceipt,
  type SettingsTargetRequest,
  type SpaceId,
  type StartAuthoringWorkflowRequest,
  string,
  type TalkReceipt,
  type UsagePage,
  type VisitorMapView,
  type WorldAwaySummary,
  type WorldDirectory,
  type WorldReadiness,
  type WorldStatus,
} from "@clockgrove/contracts/client";
import type { CredentialProvider } from "./credentials.js";
import type { ActOptions } from "./living-world.js";
import { sameSceneScope } from "./scene-patch.js";
import { type ClientTelemetry, record } from "./telemetry.js";
import {
  type CallTrace,
  responseTraceId,
  type Traced,
  type TraceOptions,
  traceCall,
} from "./trace.js";
import {
  decodeMediaSearch,
  decodeTurnMediaChoices,
  type MediaSearchResult,
  type TurnMediaChoices,
  turnDecoder,
  turnRequest,
  type VisitorMediaRequest,
} from "./turn-media.js";
import {
  decodeVisitorCommandResult,
  decodeVisitorPreview,
  decodeVisitorRefusal,
  type PersonalDetailsChallenge,
  type VisitorAction,
  type VisitorCommandResult,
  type VisitorPreview,
  visitorHelp,
  visitorRequest,
} from "./visitor-commands.js";
import { decodeWhyCaptions, decodeWhyStrip } from "./why-chain.js";
import {
  decodeWorldLook,
  decodeWorldPerceptions,
  type WorldLook,
  type WorldPerception,
} from "./world-turn.js";

/**
 * A refused request: its status and, when the answer named one, its reason (a 401's
 * `authentication_refused` reason such as `token-expired` or `membership-banned`, else the answer's
 * `error` code), so a ban can be told from an expired token.
 */
export class ApiRefusal extends Error {
  constructor(
    readonly status: number,
    readonly reason?: string,
    readonly traceId?: string,
  ) {
    super(`Runtime request refused (${status})`);
  }
}

/**
 * The runtime answers 401 `issuer-unavailable` when a trusted issuer's published keys cannot be
 * fetched. That is the issuer's outage, not the token's fault: a client retries it like a 503 and
 * does not treat it as lost authorization.
 */
export const ISSUER_UNAVAILABLE = "issuer-unavailable";

/** The reason a refusal's JSON body names: its `reason`, else its `error` code. */
export function refusalReason(json: unknown): string | undefined {
  if (json === null || typeof json !== "object") return undefined;
  const { reason, error } = json as { reason?: unknown; error?: unknown };
  if (typeof reason === "string") return reason;
  return typeof error === "string" ? error : undefined;
}

/** The `ApiRefusal` a non-OK answer carries; a 401 `issuer-unavailable` is reported as 503. */
export async function refusalFrom(response: Response): Promise<ApiRefusal> {
  let json: unknown;
  try {
    json = await response.json();
  } catch {}
  const reason = refusalReason(json);
  const status = response.status === 401 && reason === ISSUER_UNAVAILABLE ? 503 : response.status;
  return new ApiRefusal(status, reason, responseTraceId(response));
}

/**
 * The credential provider's token, or the signal's reason as soon as it aborts, so a provider that
 * never settles cannot hold a disconnect or an open timeout. A provider that fails is a 401.
 */
export async function tokenFrom(
  credential: CredentialProvider,
  signal: AbortSignal | undefined,
): Promise<string> {
  signal?.throwIfAborted();
  let aborted: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    aborted = () => reject(signal?.reason);
    signal?.addEventListener("abort", aborted, { once: true });
  });
  try {
    return await Promise.race([
      credential().catch(() => {
        throw new ApiRefusal(401);
      }),
      cancelled,
    ]);
  } finally {
    if (aborted) signal?.removeEventListener("abort", aborted);
  }
}

/** The token from play_join. A member also supplies their account credential on each call. */
export interface PlayAccess {
  readonly token: string;
  readonly credential?: CredentialProvider;
}

/** The credential and scope of one observation, with the hooks its answers report through. */
export interface WorldAccess {
  /** Called once per request, each resend included. */
  readonly credential: CredentialProvider;
  readonly scope: BrowserScope;
  /** The runtime refused the credential (401) on an interaction. */
  readonly unauthorized?: () => void;
  /** The world's mode refused the request; its shown status is stale. */
  readonly worldModeRefused?: () => void;
  /** False once this access was replaced; a tool-turn wait stops then. */
  readonly live?: () => boolean;
}

/**
 * A refusal: the server's code, and for `safety_claim_missing` the world's safety rule and the
 * engine fact (claim) the caller's token lacked, so a game can tell the player what to verify.
 */
export type Refused = {
  readonly referral?: SayReceipt["referral"];
  readonly refused: string;
  readonly safety?: SafetyRefusal;
  readonly personalDetails?: PersonalDetailsChallenge;
};
export interface SafetyRefusal {
  readonly rule: string;
  readonly claim: string;
}
export type { PersonalDetailsChallenge };
/** Options of a call that sends text others hear. */
export interface SendTextOptions extends TraceOptions {
  /** The `confirmation` or `correction` ticket of a `personal-details` answer to this same text. */
  readonly personalDetailsTicket?: string;
}
/** The request header a resend carries its personal-details ticket in. */
const PERSONAL_DETAILS_HEADER = "x-clockgrove-personal-details";

/** The codes a client reports for a command the server did not answer with its own code. */
export const CLIENT_RESULT_CODES = {
  /** No credential: nothing was sent. */
  notSignedIn: "not_signed_in",
  /** No answer at all: the transport failed. */
  runtimeUnavailable: "runtime_unavailable",
  /** An answer the client cannot decode: a 2xx that is not the result, or an error without a code. */
  invalidAnswer: "invalid_answer",
} as const;

/** The server's own code for a non-2xx answer; anything else is an answer the client cannot decode. */
function refusalOf(status: number, json: unknown): string {
  const error = (json as { error?: unknown } | undefined)?.error;
  return status >= 300 && typeof error === "string" ? error : CLIENT_RESULT_CODES.invalidAnswer;
}
/** The rule and claim a `safety_claim_missing` answer names; none on any other answer. */
function safetyOf(json: unknown): SafetyRefusal | undefined {
  const { error, rule, claim } = (json ?? {}) as Record<string, unknown>;
  return error === "safety_claim_missing" && typeof rule === "string" && typeof claim === "string"
    ? { rule, claim }
    : undefined;
}
/** The challenge a `personal-details` answer carries; none on any other answer. */
function personalDetailsOf(json: unknown): PersonalDetailsChallenge | undefined {
  const { error, outcome, kinds, reason, confirmation, correction } = (json ?? {}) as Record<
    string,
    unknown
  >;
  return (error === "personal-details" || error === "abuse") &&
    (outcome === "confirm" || outcome === "refused") &&
    Array.isArray(kinds) &&
    kinds.every((kind) => typeof kind === "string") &&
    typeof reason === "string" &&
    typeof correction === "string" &&
    (confirmation === undefined || typeof confirmation === "string")
    ? {
        outcome,
        kinds: kinds as string[],
        reason,
        ...(confirmation === undefined ? {} : { confirmation }),
        correction,
      }
    : undefined;
}
function refusedOf(answer: RuntimeAnswer): Refused {
  const safety = safetyOf(answer.body);
  const personalDetails = personalDetailsOf(answer.body);
  return {
    refused: answer.refused,
    ...tryDecode(visitorHelp, answer.body),
    ...(safety === undefined ? {} : { safety }),
    ...(personalDetails === undefined ? {} : { personalDetails }),
  };
}
export interface RuntimeAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly refused: string;
}

/** One settled pose in the observed space. Keep the entire input stable across retries. */
export interface MoveObjectWithinSpaceInput {
  readonly commandId: CommandId;
  readonly issuedAt: string;
  readonly routingEpoch: string;
  readonly authorityEpoch: string;
  readonly expectedRevision: bigint;
  readonly objectId: ObjectId;
  readonly pose: LivingPose;
}

/** A settlement receipt, an authority or kernel decision, or a failure without a decoded decision. */
export type MoveObjectWithinSpaceResult =
  | Readonly<{
      status: "committed";
      commandId: CommandId;
      revision: string;
      simulationTime: string;
      complete: boolean;
      eventCount: number;
      stateHash: string;
    }>
  | Readonly<{ status: "denied"; reasonCode: string }>
  | Readonly<{
      status: "refused";
      refusal: Readonly<{ code: string; path: string; check?: string; reason?: string }>;
    }>
  | Readonly<{ status: "failed"; refused: string; mode?: string; reason?: string }>;

function settlementResult(
  body: unknown,
  status: number,
  commandId: CommandId,
): MoveObjectWithinSpaceResult | undefined {
  if (status === 409 && refusalOf(status, body) === "world_mode_refused") {
    const { mode, reason } = decodeRecord(body, "world mode refusal");
    return {
      status: "failed",
      refused: "world_mode_refused",
      ...(typeof mode === "string" ? { mode } : {}),
      ...(typeof reason === "string" ? { reason } : {}),
    };
  }
  const result = decodeRecord(decodeCanonicalNode(body), "result");
  if (result.commandId !== commandId) return undefined;
  const value = decodeRecord(result.value, "value");
  if (
    status === 200 &&
    result.outcome === "committed" &&
    value.status === "committed" &&
    typeof value.complete === "boolean"
  ) {
    return {
      status: "committed",
      commandId,
      revision: string(value.revision, "revision"),
      simulationTime: string(value.simulationTime, "simulationTime"),
      complete: value.complete,
      eventCount: nonNegativeInteger(value.eventCount, "eventCount"),
      stateHash: string(value.stateHash, "stateHash"),
    };
  }
  if (result.outcome !== "rejected") return undefined;
  if (status === 403 && value.status === "denied")
    return { status: "denied", reasonCode: string(value.reasonCode, "reasonCode") };
  if (status === 409 && value.status === "refused") {
    const refusal = decodeRecord(value.refusal, "refusal");
    return {
      status: "refused",
      refusal: {
        code: string(refusal.code, "code"),
        path: string(refusal.path, "path"),
        ...(refusal.check === undefined ? {} : { check: string(refusal.check, "check") }),
        ...(refusal.reason === undefined ? {} : { reason: string(refusal.reason, "reason") }),
      },
    };
  }
  return undefined;
}

type ObservationEndpoint =
  | "/v1/runtime/previews/point"
  | "/v1/runtime/previews/close"
  | "/v1/runtime/previews/fork"
  | "/v1/runtime/residents/beliefs"
  | "/v1/runtime/residents/history"
  | "/v1/runtime/settings"
  | "/v1/runtime/settings/consent"
  | "/v1/runtime/settings/mute"
  | "/v1/runtime/authoring-workflow"
  | "/v1/runtime/authoring-workflow/start"
  | "/v1/runtime/ecology"
  | "/v1/runtime/entity"
  | "/v1/runtime/flashback"
  | "/v1/runtime/flashback/marks"
  | "/v1/runtime/visitors/state"
  | "/v1/runtime/visitors/turn"
  | "/v1/runtime/visitors/map"
  | "/v1/runtime/visitors/media-search"
  | "/v1/runtime/visitors/notebook"
  | "/v1/runtime/view-trace"
  | "/v1/runtime/why"
  | "/v1/runtime/world-status"
  | "/v1/runtime/away-summary"
  | "/v1/runtime/away-summary/read";

type EntityRequest = BrowserScope & {
  readonly objectId: ObjectId;
  readonly cursor?: EntitySelectionRequest["cursor"];
};

type TalkOutcome =
  | { kind: "receipt"; status: number; receipt: TalkReceipt }
  | {
      kind: "refused";
      status: number;
      error: string;
      safety?: SafetyRefusal;
      personalDetails?: PersonalDetailsChallenge;
      referral?: SayReceipt["referral"];
    }
  | { kind: "interrupted" };

function answers(request: RecordedWhyRequest, value: RecordedWhy): boolean {
  if (
    value.counterfactual &&
    value.counterfactual.previewTimelineId !== request.counterfactualPreviewTimelineId
  )
    return false;
  const { entry } = value;
  if ("eventId" in request) return entry.kind === "event" && entry.eventId === request.eventId;
  if ("scheduleId" in request)
    return (
      entry.kind === "scheduled-action" &&
      entry.scheduleId === request.scheduleId &&
      entry.idempotencyKey === request.idempotencyKey
    );
  return entry.kind === "command" && value.commandId === request.commandId;
}

/** A flashback answers the entry it was asked for, never another. */
function answersFlashback(request: FlashbackRequest, value: Flashback): boolean {
  return "eventId" in request
    ? "eventId" in value.entry && value.entry.eventId === request.eventId
    : "commandId" in value.entry && value.entry.commandId === request.commandId;
}

/** A transport or server failure decided nothing; a refusal is the server's answer. */
function outcomeOf(status: number, accepted: boolean): "accepted" | "refused" | "failed" {
  if (accepted) return "accepted";
  return status === 0 || status >= 500 ? "failed" : "refused";
}

function tryDecode<T>(decode: (value: unknown) => T, value: unknown): T | undefined {
  try {
    return decode(value);
  } catch {
    return undefined;
  }
}

function appAnswer<T>(value: unknown, name: string, decode: (value: unknown, name: string) => T) {
  const { content, ...answer } = decodeRecord(value, name);
  return { ...decode(answer, name), content: livingContent(content, name + ".content") };
}

/** The player-facing HTTP reads and commands of one runtime origin. */
export class WorldClient {
  constructor(
    readonly origin: string,
    private readonly options: {
      readonly fetch?: typeof fetch;
      readonly telemetry?: ClientTelemetry;
    } = {},
  ) {}

  // Resolved per request: a replaced global fetch is the one used.
  private send(endpoint: string, init: RequestInit, trace: CallTrace): Promise<Response> {
    return trace.send(new URL(endpoint, this.origin), init, this.options.fetch);
  }

  /** Records one interaction's outcome: accepted, refused by the server, or failed. */
  measureOutcome(status: number, accepted: boolean): void {
    record(this.options.telemetry, "interaction_outcome", outcomeOf(status, accepted));
  }

  private async read<T>(
    endpoint: ObservationEndpoint | "/v1/runtime/world-directory" | "/v1/runtime/play",
    credential: CredentialProvider,
    body: object,
    signal: AbortSignal,
    decode: (value: unknown) => T,
    trace: CallTrace,
  ): Promise<T> {
    // A read whose provider gives no token is refused as unauthenticated, before any request.
    const token = await tokenFrom(credential, signal);
    try {
      const response = await this.send(
        endpoint,
        {
          method: "POST",
          signal,
          cache: "no-store",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        trace,
      );
      if (!response.ok) throw await refusalFrom(response);
      return decode(await response.json());
    } catch (error) {
      record(this.options.telemetry, "client_errors", "query");
      // Callers retain only public status and reason, never transport or decoder diagnostics.
      throw error instanceof ApiRefusal
        ? new ApiRefusal(error.status, error.reason, error.traceId)
        : new ApiRefusal(503, undefined, trace.traceId);
    }
  }

  private async readObservation<T extends BrowserScope>(
    endpoint: ObservationEndpoint,
    credential: CredentialProvider,
    request: BrowserScope & {
      readonly readThroughEventId?: EventId;
      readonly presents?: ClientPresents;
      readonly forms?: readonly ClientForm[];
    },
    signal: AbortSignal,
    decode: (value: unknown) => T,
    trace: CallTrace,
  ): Promise<T> {
    const value = await this.read(
      endpoint,
      credential,
      { version: 1, ...request },
      signal,
      decode,
      trace,
    );
    if (!sameSceneScope(request, value)) throw new ApiRefusal(403, undefined, trace.traceId);
    return value;
  }

  inspectResidentBeliefs(
    credential: CredentialProvider,
    request: Omit<ResidentHistoryRequest, "beforeSequence">,
    signal: AbortSignal,
    options?: TraceOptions,
  ) {
    return traceCall(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/residents/beliefs",
        credential,
        request,
        signal,
        decodeResidentBeliefs,
        trace,
      );
      if (value.actorId !== request.actorId) throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  readResidentHistory(
    credential: CredentialProvider,
    request: ResidentHistoryRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ) {
    return traceCall(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/residents/history",
        credential,
        request,
        signal,
        decodeResidentHistory,
        trace,
      );
      if (value.actorId !== request.actorId) throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }
  /**
   * `presents` says what this app can show; without it every media kind reads as text only. `forms`
   * says whether it presents choices and takes a description with each picture.
   */
  readSettings(
    credential: CredentialProvider,
    scope: BrowserScope & {
      readonly presents?: ClientPresents;
      readonly forms?: readonly ClientForm[];
    },
    signal: AbortSignal,
    options?: TraceOptions,
  ) {
    return traceCall(options, (trace) =>
      this.readObservation(
        "/v1/runtime/settings",
        credential,
        scope,
        signal,
        decodeSettingsView,
        trace,
      ),
    );
  }
  readDeliveryConsent(
    credential: CredentialProvider,
    request: SettingsTargetRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ) {
    return traceCall(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/settings/consent",
        credential,
        request,
        signal,
        decodeDeliveryConsentView,
        trace,
      );
      if (value.actorId !== request.actorId || value.sessionId !== request.sessionId)
        throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }
  readActorMute(
    credential: CredentialProvider,
    request: SettingsTargetRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ) {
    return traceCall(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/settings/mute",
        credential,
        request,
        signal,
        decodeActorMuteReadView,
        trace,
      );
      if (value.actorId !== request.actorId || value.sessionId !== request.sessionId)
        throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  readDirectory(
    credential: CredentialProvider,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<WorldDirectory> {
    return traceCall(options, (trace) =>
      this.read(
        "/v1/runtime/world-directory",
        credential,
        { version: 1 },
        signal,
        decodeWorldDirectory,
        trace,
      ),
    );
  }

  /** Reads the pack-ranked material feed; repetitive items retain every authorized source event ID. */
  readWorldStatus(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<WorldStatus> {
    return traceCall(options, (trace) =>
      this.readObservation(
        "/v1/runtime/world-status",
        credential,
        scope,
        signal,
        decodeWorldStatus,
        trace,
      ),
    );
  }

  readVisitorMap(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<VisitorMapView> {
    return traceCall(options, (trace) =>
      this.readObservation(
        "/v1/runtime/visitors/map",
        credential,
        scope,
        signal,
        decodeVisitorMap,
        trace,
      ),
    );
  }

  /** Ask the world for this visitor's current turn, its available forms or a pending play. */
  readTurnMedia(
    credential: CredentialProvider,
    scope: BrowserScope,
    request: VisitorMediaRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ) {
    return traceCall(options, (trace) =>
      this.read(
        "/v1/runtime/visitors/turn",
        credential,
        { scope: { version: 1, ...scope }, ...turnRequest(request) },
        signal,
        turnDecoder(request),
        trace,
      ),
    );
  }

  /**
   * Keeps the visitor's choice of pictures and sound in this world, and answers both. A switch left
   * out is unchanged. Read a turn by them with `{ turnMedia: "preferred" }`.
   */
  keepTurnMedia(
    credential: CredentialProvider,
    scope: BrowserScope,
    { pictures, sound }: Partial<TurnMediaChoices>,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<TurnMediaChoices> {
    return traceCall(options, (trace) =>
      this.read(
        "/v1/runtime/visitors/turn",
        credential,
        { scope: { version: 1, ...scope }, turnMedia: "choices", pictures, sound },
        signal,
        decodeTurnMediaChoices,
        trace,
      ),
    );
  }

  /** Finds brought photographs and recordings the visitor can see, by words about them. */
  searchMedia(
    credential: CredentialProvider,
    scope: BrowserScope,
    words: string,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<MediaSearchResult> {
    return traceCall(options, (trace) =>
      this.read(
        "/v1/runtime/visitors/media-search",
        credential,
        { version: 1, ...scope, words },
        signal,
        decodeMediaSearch,
        trace,
      ),
    );
  }

  /** Take one action or submit the player's words. A pending outcome must not be blindly retried. */
  turn(
    access: PlayAccess,
    input: ActOptions,
    signal: AbortSignal = new AbortController().signal,
    options?: TraceOptions,
  ) {
    return traceCall(options, (trace) =>
      this.read(
        "/v1/runtime/play",
        access.credential ?? (async () => access.token),
        { ...input, token: access.credential ? access.token : undefined },
        signal,
        (value) => appAnswer(value, "turn", livingAnswers.play_act),
        trace,
      ),
    );
  }

  /** Read the place, unread items and open acts without acting. */
  look(
    access: PlayAccess,
    signal: AbortSignal = new AbortController().signal,
    options?: TraceOptions & Pick<ActOptions, "turnMedia" | "presents">,
  ) {
    return traceCall(options, (trace) =>
      this.read(
        "/v1/runtime/play",
        access.credential ?? (async () => access.token),
        {
          token: access.credential ? access.token : undefined,
          turnMedia: options?.turnMedia,
          presents: options?.presents,
        },
        signal,
        (value) => appAnswer(value, "look", livingAnswers.play_look),
        trace,
      ),
    );
  }

  /** One scene read. Advance the unread cursor only when delivering the items. */
  readVisitorState(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    options?: TraceOptions & { consume?: true },
  ) {
    return traceCall(options, (trace) =>
      this.sceneState(credential, scope, signal, trace, options?.consume),
    );
  }

  private sceneState(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    trace: CallTrace,
    consume?: true,
  ) {
    return this.read(
      "/v1/runtime/visitors/state",
      credential,
      { version: 1, ...scope, consume },
      signal,
      (value) => ({
        look: decodeWorldLook(value),
        items: decodeWorldPerceptions(decodeRecord(value, "state").news),
      }),
      trace,
    );
  }

  readVisitorLook(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<WorldLook> {
    return traceCall(
      options,
      async (trace) => (await this.sceneState(credential, scope, signal, trace)).look,
    );
  }

  /** Firsthand causes in words. Only draw: true starts a paid strip, returned separately. */
  readWhyComic(
    { credential, scope }: WorldAccess,
    thing: string,
    {
      draw = false,
      signal = new AbortController().signal,
    }: { draw?: boolean; signal?: AbortSignal } = {},
    options?: TraceOptions,
  ) {
    return traceCall(options, async (trace) => {
      const ask = <T>(why: true | string, decode: (value: unknown) => T) =>
        this.read(
          "/v1/runtime/visitors/notebook",
          credential,
          { scope: { version: 1, ...scope }, thing, why },
          signal,
          decode,
          trace,
        );
      const { steps, captions, key, reason, reasonCode } = await ask(true, decodeWhyCaptions);
      if (!draw) return { steps, captions, reason, reasonCode };
      const strip = key
        ? ask(key, decodeWhyStrip).catch(() => ({
            reasonCode: "unavailable",
            reason: "The strip could not be fetched.",
          }))
        : Promise.resolve({
            reasonCode: reasonCode ?? "unavailable",
            reason: reason ?? "The strip is unavailable.",
          });
      return { steps, captions, reason, reasonCode, strip };
    });
  }

  /**
   * A page of the visitor's notebook, the latest first: what they perceived and who told them what,
   * all of it or `about` one person, place or thing by id or name. `before` is a page's `earlier`.
   */
  readNotebook(
    credential: CredentialProvider,
    scope: BrowserScope,
    query: {
      readonly about?: string;
      readonly before?: string;
      readonly thing?: string;
      readonly damage?: true;
    },
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<NotebookPage> {
    return traceCall(options, (trace) =>
      this.read(
        "/v1/runtime/visitors/notebook",
        credential,
        { ...query, scope: { version: 1, ...scope } },
        signal,
        decodeNotebookPage,
        trace,
      ),
    );
  }

  /** What a shared guest perceived since they last asked, oldest first; each is told once. */
  readGuestPerceptions(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<readonly WorldPerception[]> {
    return traceCall(
      options,
      async (trace) => (await this.sceneState(credential, scope, signal, trace, true)).items,
    );
  }

  readEcology(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<EcologyObservation> {
    return traceCall(options, (trace) =>
      this.readObservation(
        "/v1/runtime/ecology",
        credential,
        scope,
        signal,
        decodeEcologyObservation,
        trace,
      ),
    );
  }

  /**
   * Summarizes authorized events across the world since this member’s timeline cursor
   * without a model. Includes other visitors’ arrivals, departures, moves, speech and
   * emotes the member could perceive at the time, plus same-room whispers addressed
   * to the member. Use each cited source’s scope and event ID with `readWhy`.
   */
  readAwaySummary(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    afterEventId?: EventId,
    options?: TraceOptions,
  ): Traced<WorldAwaySummary> {
    return traceCall(options, (trace) =>
      this.readObservation(
        "/v1/runtime/away-summary",
        credential,
        { ...scope, ...(afterEventId === undefined ? {} : { afterEventId }) },
        signal,
        decodeWorldAwaySummary,
        trace,
      ),
    );
  }

  /** Marks through the receipt returned by readAwaySummary for this member alone. */
  markSummaryRead(
    credential: CredentialProvider,
    scope: BrowserScope,
    readThroughEventId: EventId,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<WorldAwaySummary> {
    return traceCall(options, (trace) =>
      this.readObservation(
        "/v1/runtime/away-summary/read",
        credential,
        { ...scope, readThroughEventId },
        signal,
        decodeWorldAwaySummary,
        trace,
      ),
    );
  }

  /**
   * A routed world's readiness. The runtime answers a world that is not ready with 409
   * `world_not_ready` and its provisioning state; any other refusal is kept.
   */
  readWorldReadiness(
    credential: CredentialProvider,
    scope: BrowserScope,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<WorldReadiness> {
    return traceCall<WorldReadiness>(options, async (trace) => {
      const token = await tokenFrom(credential, signal);
      let response: Response;
      try {
        response = await this.send(
          "/v1/runtime/world-readiness",
          {
            method: "POST",
            signal,
            cache: "no-store",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ version: 1, ...scope }),
          },
          trace,
        );
      } catch {
        record(this.options.telemetry, "client_errors", "query");
        throw new ApiRefusal(503, undefined, trace.traceId);
      }
      // A refusal (a world the principal may not observe, an expired session) is the arrival's
      // answer, not a client error: it is returned unmeasured, as the directory's refusal is.
      if (response.status !== 200 && response.status !== 409) throw await refusalFrom(response);
      try {
        return decodeWorldReadiness(await response.json());
      } catch {
        record(this.options.telemetry, "client_errors", "query");
        throw new ApiRefusal(503, undefined, trace.traceId);
      }
    });
  }

  /** Find your own public act without inspector access. */
  copyPoint(
    credential: CredentialProvider,
    request: BrowserScope & { readonly commandId: string },
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<string> {
    return traceCall<string>(options, (trace) =>
      this.read(
        "/v1/runtime/previews/point",
        credential,
        { ...request, version: 1 },
        signal,
        (body) => {
          const { journalPosition } = decodeRecord(body, "copy point");
          if (typeof journalPosition !== "string" || !/^[1-9][0-9]{0,18}$/u.test(journalPosition))
            throw new Error("invalid position");
          return journalPosition;
        },
        trace,
      ),
    );
  }

  /** Open a playable branch at a visible live journal position. Retry with the same forkRequestId. */
  forkAt(
    credential: CredentialProvider,
    request: BrowserScope & { readonly forkRequestId: string; readonly journalPosition: string },
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<BrowserScope> {
    return traceCall<BrowserScope>(options, async (trace) => {
      const branch = await this.read(
        "/v1/runtime/previews/fork",
        credential,
        { ...request, version: 1 },
        signal,
        decodeBrowserScope,
        trace,
      );
      if (
        branch.tenantId !== request.tenantId ||
        branch.worldId !== request.worldId ||
        branch.spaceId !== request.spaceId ||
        branch.timelineId === request.timelineId
      )
        throw new ApiRefusal(403, undefined, trace.traceId);
      return branch;
    });
  }

  /** Archive a copy using the current owner's live scope. */
  closeCopy(
    credential: CredentialProvider,
    request: BrowserScope & { readonly branchTimelineId: BrowserScope["timelineId"] },
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<BrowserScope> {
    return traceCall<BrowserScope>(options, async (trace) => {
      const closed = await this.read(
        "/v1/runtime/previews/close",
        credential,
        { ...request, version: 1 },
        signal,
        decodeBrowserScope,
        trace,
      );
      if (
        closed.tenantId !== request.tenantId ||
        closed.worldId !== request.worldId ||
        closed.spaceId !== request.spaceId ||
        closed.timelineId !== request.branchTimelineId
      )
        throw new ApiRefusal(403, undefined, trace.traceId);
      return closed;
    });
  }

  startAuthoringWorkflow(
    credential: CredentialProvider,
    request: StartAuthoringWorkflowRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<AuthoringWorkflowView> {
    return traceCall<AuthoringWorkflowView>(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/authoring-workflow/start",
        credential,
        request,
        signal,
        decodeAuthoringWorkflowView,
        trace,
      );
      if (value.snapshot.applicationRunId !== request.applicationRunId)
        throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  readAuthoringWorkflow(
    credential: CredentialProvider,
    request: AuthoringWorkflowRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<AuthoringWorkflowView> {
    return traceCall<AuthoringWorkflowView>(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/authoring-workflow",
        credential,
        request,
        signal,
        decodeAuthoringWorkflowView,
        trace,
      );
      if (value.snapshot.applicationRunId !== request.applicationRunId)
        throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  readEntity(
    credential: CredentialProvider,
    request: EntityRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<EntitySelection> {
    return traceCall<EntitySelection>(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/entity",
        credential,
        request,
        signal,
        decodeEntitySelection,
        trace,
      );
      if (value.objectId !== request.objectId) throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  readWhy(
    credential: CredentialProvider,
    request: RecordedWhyRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<RecordedWhy> {
    return traceCall<RecordedWhy>(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/why",
        credential,
        request,
        signal,
        decodeRecordedWhy,
        trace,
      );
      if (!answers(request, value)) throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  readFlashback(
    credential: CredentialProvider,
    request: FlashbackRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<Flashback> {
    return traceCall<Flashback>(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/flashback",
        credential,
        request,
        signal,
        decodeFlashback,
        trace,
      );
      if (!answersFlashback(request, value)) throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  /** Marks of an entity, a region or a zone; an answer about another target is refused. */
  readMarks(
    credential: CredentialProvider,
    request: FlashbackMarksRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<FlashbackMarks> {
    return traceCall<FlashbackMarks>(options, async (trace) => {
      const value = await this.readObservation(
        "/v1/runtime/flashback/marks",
        credential,
        request,
        signal,
        decodeFlashbackMarks,
        trace,
      );
      const { target } = value;
      const answered =
        "objectId" in request
          ? "objectId" in target && target.objectId === request.objectId
          : "regionId" in request
            ? "regionId" in target && target.regionId === request.regionId
            : "zoneId" in target && target.zoneId === request.zoneId;
      if (!answered) throw new ApiRefusal(403, undefined, trace.traceId);
      return value;
    });
  }

  readViewTrace(
    credential: CredentialProvider,
    request: ClientViewTraceRequest,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<ClientViewTrace> {
    return traceCall(options, (trace) =>
      this.readObservation(
        "/v1/runtime/view-trace",
        credential,
        request,
        signal,
        decodeClientViewTrace,
        trace,
      ),
    );
  }

  /** A command's receipt status from its causal chain; "denied" without inspection authority. */
  inspectCommand(
    credential: CredentialProvider,
    scope: BrowserScope,
    commandId: string,
    signal: AbortSignal,
    options?: TraceOptions,
  ): Traced<"denied" | "unavailable" | { readonly commandId: string; readonly status: string }> {
    return traceCall<
      "denied" | "unavailable" | { readonly commandId: string; readonly status: string }
    >(options, async (trace) => {
      const token = await tokenFrom(credential, signal);
      const response = await this.send(
        "/v1/runtime/causal-chain",
        {
          method: "POST",
          signal,
          cache: "no-store",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ schemaVersion: 1, ...scope, commandId }),
        },
        trace,
      );
      if (response.status === 403) return "denied";
      if (!response.ok) return "unavailable";
      const field = (node: unknown, key: string): unknown =>
        Array.isArray(node) && node.length === 2 && node[0] === "record" && Array.isArray(node[1])
          ? node[1].find(
              (pair: unknown) => Array.isArray(pair) && pair.length === 2 && pair[0] === key,
            )?.[1]
          : undefined;
      const text = (node: unknown): string | undefined =>
        Array.isArray(node) &&
        node.length === 2 &&
        node[0] === "string" &&
        typeof node[1] === "string"
          ? node[1]
          : undefined;
      const receipt = field(await response.json(), "receipt");
      const id = text(field(receipt, "commandId"));
      const status = text(field(receipt, "status"));
      return id === commandId &&
        status !== undefined &&
        COMMAND_RECEIPT_STATUSES.some((known) => known === status)
        ? { commandId: id, status }
        : "unavailable";
    });
  }

  /** One interaction under the access's scope; a transport failure is status 0. */
  interact(
    access: WorldAccess | undefined,
    endpoint: `/v1/runtime/${string}`,
    body: object,
    nestedScope = false,
    options?: TraceOptions,
    personalDetailsTicket?: string,
  ): Traced<RuntimeAnswer> {
    return traceCall<RuntimeAnswer>(options, async (trace) => {
      if (!access) return { status: 0, body: undefined, refused: CLIENT_RESULT_CODES.notSignedIn };
      const { scope } = access;
      return this.postInteraction(
        access,
        endpoint,
        nestedScope ? { version: 1, scope, ...body } : { version: 1, ...scope, ...body },
        trace,
        undefined,
        personalDetailsTicket,
      );
    });
  }

  private async postInteraction(
    access: WorldAccess,
    endpoint: `/v1/runtime/${string}`,
    body: object,
    trace: CallTrace,
    signal?: AbortSignal,
    personalDetailsTicket?: string,
  ): Promise<RuntimeAnswer> {
    let token: string;
    try {
      token = signal ? await tokenFrom(access.credential, signal) : await access.credential();
    } catch {
      signal?.throwIfAborted();
      return { status: 0, body: undefined, refused: CLIENT_RESULT_CODES.notSignedIn };
    }
    try {
      const response = await this.send(
        endpoint,
        {
          method: "POST",
          cache: "no-store",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(personalDetailsTicket === undefined
              ? {}
              : { [PERSONAL_DETAILS_HEADER]: personalDetailsTicket }),
          },
          ...(signal ? { signal } : {}),
          body: JSON.stringify(body),
        },
        trace,
      );
      const json: unknown = await response.json().catch(() => undefined);
      signal?.throwIfAborted();
      if (response.status === 401 && refusalReason(json) !== ISSUER_UNAVAILABLE)
        access.unauthorized?.();
      const error = (json as { error?: unknown } | undefined)?.error;
      if (error === "world_mode_refused") access.worldModeRefused?.();
      return { status: response.status, body: json, refused: refusalOf(response.status, json) };
    } catch {
      signal?.throwIfAborted();
      return { status: 0, body: undefined, refused: CLIENT_RESULT_CODES.runtimeUnavailable };
    }
  }

  joinVisitor(access: WorldAccess, signal?: AbortSignal, options?: TraceOptions) {
    return this.visit(access, { kind: "join" }, signal, options);
  }

  moveVisitor(access: WorldAccess, exit: string, signal?: AbortSignal, options?: TraceOptions) {
    return this.visit(access, { kind: "move", exit }, signal, options);
  }

  /** Speech others hear; a `personal-details` refusal is resent with `personalDetailsTicket`. */
  sayVisitor(access: WorldAccess, text: string, signal?: AbortSignal, options?: SendTextOptions) {
    return this.visit(access, { kind: "say", text }, signal, options);
  }

  emoteVisitor(access: WorldAccess, text: string, signal?: AbortSignal, options?: SendTextOptions) {
    return this.visit(access, { kind: "emote", text }, signal, options);
  }

  whisperVisitor(
    access: WorldAccess,
    personaId: string,
    text: string,
    signal?: AbortSignal,
    options?: SendTextOptions,
  ) {
    return this.visit(
      access,
      { kind: "whisper", recipient: { kind: "persona", personaId }, text },
      signal,
      options,
    );
  }

  /** Ask at the current world state, without taking a turn or obtaining a confirmation ticket. */
  previewVisitor(
    access: WorldAccess,
    action: VisitorAction,
    signal?: AbortSignal,
    options?: TraceOptions,
  ): Traced<VisitorPreview> {
    return traceCall<VisitorPreview>(options, async (trace) => {
      const ask = () =>
        this.askVisitor(access, action, "/v1/runtime/visitors/preview", trace, signal);
      let { request, answer } = await ask();
      // The world moved on between its state and the question. A preview changes nothing: ask anew.
      for (let again = 0; again < 2 && answer.refused === "world_command_conflict"; again += 1)
        ({ request, answer } = await ask());
      const result =
        request && answer.status === 200 ? tryDecode(decodeVisitorPreview, answer.body) : undefined;
      this.measureOutcome(answer.status, result?.status === "accepted");
      if (result) return result;
      if (answer.status === 403 || answer.refused === "world_mode_refused") {
        const body = answer.body as { error?: unknown; reason?: unknown } | undefined;
        const refusal = tryDecode(decodeVisitorRefusal, {
          code: body?.error,
          reason: body?.reason,
        });
        if (refusal) return { status: "refused", refusal };
      }
      return { status: "failed", refused: answer.refused };
    });
  }

  private async askVisitor(
    access: WorldAccess,
    action: VisitorAction,
    path: "/v1/runtime/commands" | "/v1/runtime/visitors/preview",
    trace: CallTrace,
    signal?: AbortSignal,
    ticket?: string,
  ) {
    const context = await this.postInteraction(
      access,
      "/v1/runtime/visitors/state",
      {
        version: 1,
        ...access.scope,
        remember: false,
        ...(path === "/v1/runtime/visitors/preview" && { revision: "stored" }),
      },
      trace,
      signal,
    );
    const request =
      context.status === 200
        ? tryDecode(
            (body) => visitorRequest(access.scope, decodeRecord(body, "state").command, action),
            context.body,
          )
        : undefined;
    const answer = request
      ? await this.postInteraction(access, path, request.body, trace, signal, ticket)
      : context;
    return { request, answer };
  }

  private visit(
    access: WorldAccess,
    action: VisitorAction,
    signal?: AbortSignal,
    options?: SendTextOptions,
  ): Traced<VisitorCommandResult> {
    return traceCall<VisitorCommandResult>(options, async (trace) => {
      const { request, answer } = await this.askVisitor(
        access,
        action,
        "/v1/runtime/commands",
        trace,
        signal,
        options?.personalDetailsTicket,
      );
      const result =
        request &&
        tryDecode(
          (body) => decodeVisitorCommandResult(body, request.commandId, answer.status),
          answer.body,
        );
      this.measureOutcome(answer.status, result?.status === "committed");
      if (result) return result;
      const help = tryDecode(visitorHelp, answer.body);
      const reason = (answer.body as { reason?: unknown } | undefined)?.reason;
      if (
        (answer.status === 403 &&
          typeof reason === "string" &&
          answer.refused !== CLIENT_RESULT_CODES.invalidAnswer) ||
        (answer.status === 409 && answer.refused === "world_mode_refused")
      ) {
        const refusal = tryDecode(decodeVisitorRefusal, { code: answer.refused, reason });
        if (refusal) return { status: "refused", ...help, refusal };
      }
      // Held for personal details: nothing was kept; the tickets resend the same text.
      const personalDetails = personalDetailsOf(answer.body);
      if (personalDetails !== undefined)
        return {
          status: "refused",
          ...help,
          refusal: {
            code: answer.refused === "abuse" ? "abuse" : "personal-details",
            reason: personalDetails.reason,
          },
          personalDetails,
        };
      return { status: "failed", ...help, refused: answer.refused };
    });
  }

  /** Report the final pose once physics settles. The runtime resolves the authenticated mover. */
  moveObjectWithinSpace(
    access: WorldAccess | undefined,
    input: MoveObjectWithinSpaceInput,
    signal?: AbortSignal,
    options?: TraceOptions,
  ): Traced<MoveObjectWithinSpaceResult> {
    return traceCall<MoveObjectWithinSpaceResult>(options, async (trace) => {
      if (!access) return { status: "failed", refused: CLIENT_RESULT_CODES.notSignedIn };
      const { tenantId, worldId, timelineId } = access.scope;
      const { commandId, issuedAt, expectedRevision, objectId, pose } = input;
      const command = encodeCanonicalNode({
        schemaVersion: 1,
        commandId,
        type: "object.move_within_space",
        target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
        expected: { partitionRevision: expectedRevision },
        issuedAt,
        context: { version: 1, correlationId: `correlation-${commandId}`, requestId: commandId },
        attribution: { effectiveActorId: "participant", causalRootActionId: `action-${commandId}` },
        payload: { schemaVersion: 1, objectId, pose },
      });
      const answer = await this.postInteraction(
        access,
        "/v1/runtime/commands",
        {
          schemaVersion: 1,
          ...access.scope,
          routingEpoch: input.routingEpoch,
          authorityEpoch: input.authorityEpoch,
          command,
        },
        trace,
        signal,
      );
      const result = tryDecode(
        (body) => settlementResult(body, answer.status, commandId),
        answer.body,
      );
      this.measureOutcome(answer.status, result?.status === "committed");
      return result ?? { status: "failed", refused: answer.refused };
    });
  }

  /** An interaction whose 200 answer decodes to `T`; anything else is its refusal. */
  call<T>(
    access: WorldAccess | undefined,
    endpoint: `/v1/runtime/${string}`,
    body: object,
    decode: (value: unknown) => T,
    options?: TraceOptions,
  ): Traced<T | Refused> {
    return traceCall<T | Refused>(options, async (trace) => {
      const answer = await this.interact(access, endpoint, body, false, trace);
      const value =
        answer.status === 200 && answer.body !== undefined
          ? tryDecode(decode, answer.body)
          : undefined;
      return value ?? refusedOf(answer);
    });
  }

  /**
   * Asks the runtime to change the viewed space. A transport or server failure is "failed", not a
   * disposition: the server decided nothing. 401 or 403 is "denied".
   */
  changeViewedSpace(
    access: WorldAccess,
    targetSpaceId: SpaceId,
    selectedEntityId?: ObjectId,
    options?: TraceOptions,
  ): Traced<FollowDisposition | "changed" | "failed" | "denied"> {
    return traceCall<FollowDisposition | "changed" | "failed" | "denied">(
      options,
      async (trace) => {
        let token: string;
        try {
          token = await access.credential();
        } catch {
          return "denied";
        }
        let response: Response;
        try {
          response = await this.send(
            "/v1/runtime/viewed-space",
            {
              method: "POST",
              cache: "no-store",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                type: "change_viewed_space",
                requestId: crypto.randomUUID(),
                scope: access.scope,
                targetSpaceId,
                ...(selectedEntityId ? { selectedEntityId } : {}),
              }),
            },
            trace,
          );
        } catch {
          return "failed";
        }
        if (response.status === 401 || response.status === 403) {
          // The issuer's outage is a failure to retry, not a denial.
          const { status } = await refusalFrom(response);
          return status === 503 ? "failed" : "denied";
        }
        if (response.status === 204) return "changed";
        try {
          if (response.status !== 200) throw new ApiRefusal(response.status);
          return decodeFollowDisposition(await response.json());
        } catch {
          return "failed";
        }
      },
    );
  }

  /**
   * Offers one unit of a resource as a typed Influence intent. The server resolves attribution; a
   * rejected receipt is still a receipt, while a body that is not one means refusal before intent.
   */
  influence(
    access: WorldAccess | undefined,
    objectId: ObjectId,
    resourceKind: string,
    expectedRevision: string | undefined,
    options?: TraceOptions,
  ): Traced<InfluenceReceipt | Refused> {
    return traceCall<InfluenceReceipt | Refused>(options, async (trace) => {
      const answer = await this.interact(
        access,
        "/v1/runtime/influence",
        {
          intentId: crypto.randomUUID(),
          objectId,
          // The intent is proposed against the revision this observer saw.
          expectedRevision,
          resourceKind,
        },
        false,
        trace,
      );
      const receipt =
        answer.body === undefined ? undefined : tryDecode(decodeInfluenceReceipt, answer.body);
      this.measureOutcome(answer.status, receipt?.status === "committed");
      return receipt ?? { refused: answer.refused };
    });
  }

  /** Transfer a unit of finite stock from the named donor to the addressed holder. */
  gift(
    access: WorldAccess | undefined,
    fromObjectId: ObjectId,
    objectId: ObjectId,
    resourceKind: string,
    expectedRevision: string,
    options?: TraceOptions,
  ): Traced<GiftReceipt | Refused> {
    return traceCall<GiftReceipt | Refused>(options, async (trace) => {
      const answer = await this.interact(
        access,
        "/v1/runtime/gift",
        {
          intentId: crypto.randomUUID(),
          fromObjectId,
          objectId,
          expectedRevision,
          resourceKind,
        },
        false,
        trace,
      );
      const receipt =
        answer.body === undefined ? undefined : tryDecode(decodeGiftReceipt, answer.body);
      this.measureOutcome(answer.status, receipt?.status === "committed");
      return receipt ?? { refused: answer.refused };
    });
  }

  /** An explicit public line: the only way an actor speaks aloud. */
  say(
    access: WorldAccess | undefined,
    actorId: ObjectId,
    text: string,
    options?: SendTextOptions,
  ): Traced<SayReceipt | Refused> {
    return traceCall<SayReceipt | Refused>(options, async (trace) => {
      const answer = await this.interact(
        access,
        "/v1/runtime/say",
        {
          messageId: crypto.randomUUID(),
          actorId,
          text,
        },
        false,
        trace,
        options?.personalDetailsTicket,
      );
      const receipt =
        answer.status === 200 && answer.body !== undefined
          ? tryDecode(decodeSayReceipt, answer.body)
          : undefined;
      this.measureOutcome(answer.status, receipt !== undefined);
      return receipt ?? refusedOf(answer);
    });
  }

  /** Sends one Talk turn; streamed deltas and phases are reported, never kept. */
  streamTalk(
    access: WorldAccess | undefined,
    turn: { readonly sessionId: string; readonly messageId: string; readonly text: string },
    onDelta: (text: string) => void,
    onPhase: (phase: string, callId?: string) => void,
    options?: TraceOptions,
    personalDetailsTicket?: string,
  ): Traced<TalkOutcome> {
    return traceCall<TalkOutcome>(options, async (trace) => {
      if (!access) return { kind: "refused", status: 0, error: CLIENT_RESULT_CODES.notSignedIn };
      let token: string;
      try {
        token = await access.credential();
      } catch {
        return { kind: "refused", status: 0, error: CLIENT_RESULT_CODES.notSignedIn };
      }
      try {
        const response = await this.send(
          "/v1/runtime/talk",
          {
            method: "POST",
            cache: "no-store",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              accept: "application/x-ndjson",
              ...(personalDetailsTicket === undefined
                ? {}
                : { [PERSONAL_DETAILS_HEADER]: personalDetailsTicket }),
            },
            body: JSON.stringify({ version: 1, ...access.scope, ...turn }),
          },
          trace,
        );
        if (!response.headers.get("content-type")?.includes("application/x-ndjson")) {
          const json: unknown = await response.json().catch(() => undefined);
          if (response.status === 401 && refusalReason(json) !== ISSUER_UNAVAILABLE)
            access.unauthorized?.();
          const receipt = response.status === 200 ? tryDecode(decodeTalkReceipt, json) : undefined;
          if (receipt) return { kind: "receipt", status: 200, receipt };
          const error = (json as { error?: unknown } | undefined)?.error;
          if (error === "turn_interrupted") return { kind: "interrupted" };
          if (error === "world_mode_refused") access.worldModeRefused?.();
          const safety = safetyOf(json);
          const personalDetails = personalDetailsOf(json);
          return {
            kind: "refused",
            status: response.status,
            error: refusalOf(response.status, json),
            ...tryDecode(visitorHelp, json),
            ...(safety === undefined ? {} : { safety }),
            ...(personalDetails === undefined ? {} : { personalDetails }),
          };
        }
        const reader = response.body?.getReader();
        if (!reader) return { kind: "interrupted" };
        const decoder = new TextDecoder();
        let buffered = "";
        const read = (line: string) => {
          const frame = tryDecode(
            (value) => decodeTalkStreamFrame(value),
            (() => {
              try {
                return JSON.parse(line) as unknown;
              } catch {
                return undefined;
              }
            })(),
          );
          if (frame?.type === "delta") onDelta(frame.text);
          if (frame?.type === "tool")
            onPhase(
              frame.status === "queued"
                ? "tool_waiting"
                : frame.status === "using"
                  ? "tool_using"
                  : "tool_completed",
              frame.callId,
            );
          return frame;
        };
        for (;;) {
          const { done, value } = await reader.read();
          buffered += decoder.decode(value, { stream: !done });
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            const frame = line.trim() ? read(line) : undefined;
            if (frame?.type === "receipt")
              return { kind: "receipt", status: 200, receipt: frame.receipt };
            if (frame?.type === "refused")
              return { kind: "refused", status: frame.status, error: frame.error };
          }
          if (done) return { kind: "interrupted" };
        }
      } catch {
        return { kind: "interrupted" };
      }
    });
  }

  turnStatus(
    access: WorldAccess | undefined,
    sessionId: string,
    messageId: string,
    options?: TraceOptions,
  ) {
    return this.call(
      access,
      "/v1/runtime/turns/status",
      { sessionId, messageId },
      decodeTurnStatus,
      options,
    );
  }
  cancelTurn(
    access: WorldAccess | undefined,
    sessionId: string,
    messageId: string,
    options?: TraceOptions,
  ) {
    return this.call(
      access,
      "/v1/runtime/turns/cancel",
      { sessionId, messageId },
      decodeTurnStatus,
      options,
    );
  }
  listConversations(access: WorldAccess | undefined, actorId: ObjectId, options?: TraceOptions) {
    return this.call(
      access,
      "/v1/runtime/conversations/list",
      { actorId },
      decodeConversationList,
      options,
    );
  }
  createConversation(
    access: WorldAccess | undefined,
    actorId: ObjectId,
    title?: string,
    options?: TraceOptions,
  ) {
    return this.call(
      access,
      "/v1/runtime/conversations/create",
      { actorId, ...(title ? { title } : {}) },
      decodeConversationSession,
      options,
    );
  }
  readConversation(
    access: WorldAccess | undefined,
    sessionId: string,
    afterSequence?: number,
    options?: TraceOptions,
  ) {
    return this.call(
      access,
      "/v1/runtime/conversations/read",
      { sessionId, ...(afterSequence ? { afterSequence } : {}) },
      decodeConversationTranscript,
      options,
    );
  }
  /** The session actor's offers; asking records each as shown (issue 329). */
  showOffers(access: WorldAccess | undefined, sessionId: string, options?: TraceOptions) {
    return this.call(
      access,
      "/v1/runtime/conversations/offers",
      { sessionId },
      decodeOfferList,
      options,
    );
  }
  /** Records the choice of an offer shown in the session; checkout stays the developer's. */
  chooseOffer(
    access: WorldAccess | undefined,
    sessionId: string,
    offerId: string,
    options?: TraceOptions,
  ) {
    return this.call(
      access,
      "/v1/runtime/conversations/offers/choose",
      { sessionId, offerId },
      decodeOfferChoice,
      options,
    );
  }
  titleConversation(
    access: WorldAccess | undefined,
    sessionId: string,
    title: string,
    options?: TraceOptions,
  ) {
    return this.call(
      access,
      "/v1/runtime/conversations/title",
      { sessionId, title },
      decodeConversationSession,
      options,
    );
  }
  archiveConversation(
    access: WorldAccess | undefined,
    sessionId: string,
    archived: boolean,
    options?: TraceOptions,
  ) {
    return this.call(
      access,
      "/v1/runtime/conversations/archive",
      { sessionId, archived },
      decodeConversationSession,
      options,
    );
  }
  deleteConversation(
    access: WorldAccess | undefined,
    sessionId: string,
    options?: TraceOptions,
  ): Traced<true | Refused> {
    return this.call(
      access,
      "/v1/runtime/conversations/delete",
      { sessionId },
      (value) => {
        if ((value as { deleted?: unknown } | null)?.deleted !== true)
          throw new Error("not deleted");
        return true as const;
      },
      options,
    );
  }
  /**
   * One page of the space's usage feed, oldest first after `after` (issue 329): the owner's
   * `runtime:world-inspect` and `operator_evidence`, which the server checks.
   */
  readUsage(
    access: WorldAccess | undefined,
    after?: string,
    options?: TraceOptions,
  ): Traced<UsagePage | Refused> {
    return traceCall<UsagePage | Refused>(options, async (trace) => {
      const answer = await this.interact(
        access,
        "/v1/runtime/usage/query",
        {
          limit: 100,
          ...(after === undefined ? {} : { after }),
        },
        false,
        trace,
      );
      const page = answer.body as UsagePage | undefined;
      if (answer.status !== 200 || !Array.isArray(page?.events)) return { refused: answer.refused };
      return page;
    });
  }
}
