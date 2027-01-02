import type { z } from "zod";
import type { DecisionCallRecord, DecisionOutcome, DecisionRequest } from "./decision.js";

/**
 * The project-owned model port. Callers name an alias; provider, model, bounds and fallback are
 * pinned by the alias. No provider SDK type crosses this module.
 */
export interface ModelGateway {
  /** Streams text deltas to `onText`; resolves to an outcome and never rejects for provider faults. */
  stream(
    request: ModelRequest,
    signal?: AbortSignal,
    onText?: (delta: string) => void,
  ): Promise<ModelOutcome<string>>;
  /** Asks for JSON and validates it with `request.schema`; invalid output is `invalid_output`. */
  generateObject<T>(
    request: StructuredModelRequest<T>,
    signal?: AbortSignal,
  ): Promise<ModelOutcome<T>>;
  /**
   * A bounded Choice, Score or Boolean question through the decisions endpoint; resolves to an
   * outcome and never rejects for provider faults. Every call records its model, latency, cost,
   * label and confidence.
   */
  decide(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionOutcome>;
  inspect(alias: string): ModelRouteStatus;
}

export type ModelAttribution = {
  /** Runtime diagnostics only. Neither field is part of the accounting record. */
  readonly traceId?: string;
  readonly commandId?: string;
  readonly tenantId: string;
  readonly worldId: string;
  readonly sessionId?: string;
  readonly runId?: string;
  /** The player and their persona the call is for. */
  readonly principalId?: string;
  readonly personaId?: string;
} & (
  | { readonly actorId: string; readonly audience?: never }
  | {
      readonly actorId: null;
      readonly audience: { readonly kind: "family" | "space" | "world"; readonly id: string };
    }
);

export interface ModelMessage {
  /** Reusable system and first user text prefixes, as string slice offsets. */
  readonly cachePrefix?: { readonly system: number; readonly text: number };
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface ModelRequest {
  readonly alias: string;
  /** Caller-chosen attempt identity, repeated in the accounting record. */
  readonly callId: string;
  readonly attribution: ModelAttribution;
  readonly system: string;
  readonly messages: readonly ModelMessage[];
  /**
   * Asked before each fallback route is tried, with that route's worst case for this request
   * (`routeCostCeilingMicrousd`). Resolving false ends the call `budget_exceeded` without trying
   * it; the routes already tried keep their cost. Rejecting also skips the route: the attempts
   * already made are settled and recorded (`exhausted`), then the rejection propagates from the
   * call. Absent, every fallback is tried.
   */
  readonly admitFallback?: (route: {
    readonly routeId: string;
    readonly reserveMicrousd: number;
  }) => Promise<boolean>;
  /** Receives the settled record before a rejected admitFallback propagates without a result. */
  readonly onAdmissionError?: (record: ModelCallRecord) => Promise<void>;
  /** Local mode only: the spend host also keeps this caller's costs apart from its total. */
  readonly spendFor?: "referee";
}

export interface StructuredModelRequest<T> extends ModelRequest {
  readonly schema: z.ZodType<T>;
}

/** Explicit, recoverable failure states. None of them is thrown. */
export type ModelFailureCode =
  | "unavailable"
  | "timeout"
  | "rate_limited"
  | "refused"
  | "request_rejected"
  | "invalid_output"
  | "budget_exceeded"
  | "spend-cap-reached"
  | "input_too_large"
  | "cancelled";

export type ModelOutcome<T> =
  | Readonly<{ status: "completed"; value: T; record: ModelCallRecord }>
  | Readonly<{
      status: "failed";
      code: ModelFailureCode;
      /** True when the same request may succeed later; cognition degrades, the world continues. */
      retryable: boolean;
      record: ModelCallRecord;
      /** On `input_too_large`: the request's measured input (`inputTokenBound`) and the limit it passed. */
      inputTokens?: number;
      maxInputTokens?: number;
    }>;

export type RouteAttemptOutcome =
  | "completed"
  | "skipped_breaker_open"
  | "credential_missing"
  | "timeout_before_first_byte"
  | "timeout_after_first_byte"
  | "rate_limited"
  | "unavailable"
  | "request_rejected"
  | "refused"
  | "invalid_output"
  | "cancelled";

export type BreakerState = "closed" | "open" | "half_open";

/** One change of a route's breaker, caused by the attempt that carries it. */
export interface BreakerTransition {
  readonly routeId: string;
  readonly from: BreakerState;
  readonly to: BreakerState;
  /** The route's consecutive failures once the transition happened. */
  readonly consecutiveFailures: number;
  /** The gateway clock's time of the transition, epoch milliseconds. */
  readonly at: number;
}

export interface RouteAttempt {
  readonly routeId: string;
  readonly provider: ProviderKind;
  /** The route's pinned model name. */
  readonly model: string;
  /** The model the provider reported serving, when it reported one. */
  readonly responseModel: string | null;
  readonly outcome: RouteAttemptOutcome;
  /** HTTP status when the provider answered with one. */
  readonly httpStatus: number | null;
  readonly latencyMs: number;
  readonly firstByteMs: number | null;
  /** `null` means unknown, not zero. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Parts of `inputTokens`: read from and written to the provider's prompt cache. */
  readonly cachedInputTokens?: number | null;
  readonly cacheWriteInputTokens?: number | null;
  /** A part of `outputTokens`. */
  readonly reasoningTokens?: number | null;
  readonly costMicrousd: number | null;
  /** Cost the gateway itself reported, in USD, when it reported one. */
  readonly reportedCostUsd: number | null;
  readonly finishReason: string | null;
  /** The breaker changes this attempt caused, in order; absent when it caused none. */
  readonly breakerTransitions?: readonly BreakerTransition[];
}

/** One record per call: what was tried, what it cost, and why each route was or was not used. */
export interface ModelCallRecord {
  readonly callId: string;
  readonly alias: string;
  readonly policyVersion: string;
  readonly attribution: ModelAttribution;
  /**
   * `primary`, `fallback` (a later route ended the call), `input_refused` (the request exceeds the
   * alias's input bound), `budget_refused` (the ledger refused the call, with no attempts, or the
   * caller did not admit a fallback route, after the attempts listed) or `exhausted`.
   */
  readonly decision: "primary" | "fallback" | "input_refused" | "budget_refused" | "exhausted";
  readonly attempts: readonly RouteAttempt[];
  readonly reservedMicrousd: number;
  /** `null` when a route streamed text without reporting usage; the reservation is then spent. */
  readonly costMicrousd: number | null;
  /** SHA-256 hex of the canonical request and of the output text; the text itself is not kept. */
  readonly requestSha256: string;
  readonly outputSha256: string | null;
}

export interface ModelRouteStatus {
  readonly alias: string;
  readonly policyVersion: string;
  readonly routes: readonly Readonly<{
    routeId: string;
    provider: ProviderKind;
    model: string;
    breaker: BreakerState;
    consecutiveFailures: number;
  }>[];
}

export type ProviderKind = "scripted" | "vercel-ai-gateway" | "openrouter" | "anthropic";

/** Local correlation and decision route details passed separately from the returned record. */
export interface ModelAccountingContext extends Pick<ModelAttribution, "traceId" | "commandId"> {
  readonly routeId?: string;
  readonly provider?: ProviderKind;
  readonly httpStatus?: number | null;
}

/** Accounting leaves the gateway through this port. */
export interface ModelAccountingSink {
  record(record: ModelCallRecord, context?: ModelAccountingContext): void | Promise<void>;
  /** Decision calls are recorded here when the sink takes them. */
  recordDecision?(
    record: DecisionCallRecord,
    context?: ModelAccountingContext,
  ): void | Promise<void>;
}

/** Spend is reserved before a call and settled after it, outside any prompt. */
export interface ModelBudgetPort {
  reserve(scope: string, microusd: number): ModelBudgetReservation | undefined;
  settle(reservation: ModelBudgetReservation, actualMicrousd: number): void;
}

export interface ModelBudgetReservation {
  readonly scope: string;
  readonly microusd: number;
}

/** Resolves a credential reference (an environment name) to a secret; used only by adapters. */
export type CredentialResolver = (reference: string) => string | undefined;

/** Provider-neutral, word-timed transcription behind the model gateway boundary. */
export interface TranscriptionWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}
export interface AudioTranscription {
  readonly model: string;
  readonly version: string;
  readonly words: readonly TranscriptionWord[];
}
export interface TranscriptionPort {
  transcribe(request: {
    readonly audio: Uint8Array;
    readonly mediaType: "audio/ogg" | "audio/mp4";
    /** The submitting principal's safety identifier (issue 270); absent without a principal. */
    readonly safetyIdentifier?: string;
  }): Promise<AudioTranscription>;
}
