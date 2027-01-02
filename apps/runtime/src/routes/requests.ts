import {
  GraphNodeNotFoundError,
  GraphTraversalRefusedError,
  InspectedCommandNotFoundError,
  InspectedEventNotFoundError,
  InspectedScheduleNotFoundError,
  InspectorRateLimitedError,
  type RuntimeAuthorizationResult,
  type RuntimeFailureClass,
  type RuntimeLogFields,
  type RuntimeLogIds,
  type RuntimeLogOutcome,
  type RuntimeResponseCode,
  type WorldCommandResult,
} from "@clockgrove/application";
import { decodeOpaqueId, wireValue } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { OPERATE_GRANT } from "../inspector.js";
import { findSensitiveText } from "../sensitive-text.js";
import { authenticationRefusalBody, authenticationRefusalStatus } from "../trusted-composition.js";
import type { RuntimeScope } from "../types.js";
import { runtimeFailureClass, visitorLogIds } from "../world-commands.js";

/**
 * A request's ids for its log record, less any caller-sent value holding a sensitive-looking detail
 * and, for a visitor's command (`callerIds`), any command, correlation or request ID not in the
 * generated form: the record is written whether the command went ahead or was refused.
 */
export function loggableIds(ids: RuntimeLogIds, callerIds = false): RuntimeLogIds {
  return Object.fromEntries(
    Object.entries(callerIds ? visitorLogIds(ids) : ids).filter(
      ([, value]) => typeof value !== "string" || findSensitiveText(value).length === 0,
    ),
  ) as RuntimeLogIds;
}

/** What one request learned on its way, for its one answered record. Closed values only. */
export interface RequestNote {
  inspection?: import("../inspection-outcomes.js").InspectionOutcome;
  ids: RuntimeLogIds;
  authorization: RuntimeAuthorizationResult;
  outcome?: RuntimeLogOutcome;
  code?: RuntimeResponseCode;
  rejection?: RuntimeLogFields["code"];
  routingEpoch?: bigint;
  revision?: string;
  failureClass?: RuntimeFailureClass;
  /** The authorized caller holds `runtime:world-operate`: a server failure's body names its detail. */
  operator?: boolean;
  /** A visitor's command: its caller-made IDs are logged only in the generated form. */
  callerIds?: boolean;
  /** Unjudged words addressed to a resident alone may be dropped for an authored answer. */
  dropped?: boolean;
}

/** A bounded body exceeded its bound; answered by the route's `tooLarge`, unparsed. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("request body exceeds its bound");
    this.name = "BodyTooLargeError";
  }
}

/** The most bytes of a JSON body a route reads when it states no bound of its own. */
export const MAX_REQUEST_BYTES = 128 * 1024;

/** The request's JSON body, or `BodyTooLargeError` when it is longer than `max` bytes. */
export async function readBoundedJson(request: Request, max = MAX_REQUEST_BYTES): Promise<unknown> {
  const text = await readBoundedText(request, max);
  if (text === undefined) throw new BodyTooLargeError();
  return JSON.parse(text);
}

/**
 * The request body as UTF-8 text, or undefined when it is longer than `max` bytes: a declared
 * Content-Length over the bound is refused unread, and a streamed body stops being read at the bound.
 */
export async function readBoundedText(request: Request, max: number): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > max) {
      // Not awaited: a cloned body's cancel settles only once its other copy is cancelled too.
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // Released before decoding, so at most the joined bytes and their text are held together.
  chunks.length = 0;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Invalid UTF-8 is a malformed body, answered by the route's `invalid` like malformed JSON.
    throw new SyntaxError("request body is not UTF-8");
  }
}

/** An entry's stable refusals: each unknown entry kind has its own code. */
export function entryRefusal(note: RequestNote, error: unknown): Response | undefined {
  if (error instanceof InspectedCommandNotFoundError)
    return refusal(note, "command_not_found", 404);
  if (error instanceof InspectedEventNotFoundError) return refusal(note, "event_not_found", 404);
  if (error instanceof InspectedScheduleNotFoundError)
    return refusal(note, "schedule_not_found", 404);
  if (error instanceof InspectorRateLimitedError)
    return refusal(note, "inspection_rate_limited", 429);
  return undefined;
}

export function graphRefusal(note: RequestNote, error: unknown): Response | undefined {
  if (error instanceof GraphTraversalRefusedError)
    return refusal(note, error.code, error.code === "graph_deadline_exceeded" ? 503 : 422);
  if (error instanceof GraphNodeNotFoundError) return refusal(note, "graph_node_not_found", 404);
  if (error instanceof InspectorRateLimitedError)
    return refusal(note, "inspection_rate_limited", 429);
  return undefined;
}

export function assertContextScope(context: TrustedContext, scope: RuntimeScope): void {
  if (
    context.tenantId !== scope.tenantId ||
    context.worldId !== scope.worldId ||
    context.timelineId !== scope.timelineId ||
    context.spaceId !== scope.spaceId
  ) {
    throw new Error("authenticated context scope does not match the requested route");
  }
}

/** An observation read's own request ID and its caller's correlation, never a command identity. */
export function readMetadata(correlationHeader: string | null) {
  return {
    requestId: crypto.randomUUID(),
    correlationId: decodeOpaqueId(correlationHeader ?? crypto.randomUUID(), "CorrelationId"),
  };
}

export function jsonResponse(
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(wireValue(value)), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function authenticationRefusal(note: RequestNote, error: unknown): Response {
  const body = authenticationRefusalBody(error);
  note.code = body.error;
  return jsonResponse(body, authenticationRefusalStatus(error));
}

export function holdsOperateGrant(context: TrustedContext): boolean {
  return context.grants.some((grant) => grant === OPERATE_GRANT);
}

/** A refusal answered with its stable code. */
export function refusal(note: RequestNote, code: RuntimeResponseCode, status: number): Response {
  note.code = code;
  return jsonResponse({ error: code }, status);
}

/** A conflict, unavailability or server failure answered with its stable code and its class. */
export function failure(
  note: RequestNote,
  error: unknown,
  code: RuntimeResponseCode,
  status: number,
  detail: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  note.code = code;
  note.failureClass = runtimeFailureClass(error) ?? "internal";
  return jsonResponse({ error: code, ...detail }, status, headers);
}

export function worldResultStatus(result: WorldCommandResult): number {
  if (result.outcome === "waiting") return 202;
  return result.outcome === "committed" ? 200 : result.value.status === "denied" ? 403 : 409;
}

/**
 * Whether a Durable Object call failed because its object was lost, not because it refused: the
 * platform marks such errors `retryable` (disconnected) or `durableObjectReset` (reset or aborted).
 */
export function ownerInterrupted(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const marks = error as { readonly retryable?: unknown; readonly durableObjectReset?: unknown };
  return marks.retryable === true || marks.durableObjectReset === true;
}

export type SpeechReferral = Readonly<{ text: string; resource: string }>;

export async function withSpeechReferral(
  response: Response,
  referral?: SpeechReferral,
): Promise<Response> {
  if (!referral) return response;
  const body = (await response.json()) as object;
  return new Response(JSON.stringify({ ...body, referral }), {
    status: response.status,
    headers: response.headers,
  });
}
