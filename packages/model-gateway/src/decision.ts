import { ProviderFailure } from "./adapter.js";
import type { ModelRoute } from "./aliases.js";
import { MODEL_GATEWAYS } from "./gateways.js";
import type { BreakerTransition, ModelAttribution, ModelFailureCode } from "./port.js";

/** A bounded question: the caller lists the options; the model never invents one. */
export type DecisionQuestion =
  | Readonly<{
      type: "choice";
      /** Option label to its description. A label is the model's whole answer. */
      options: Readonly<Record<string, string | null>>;
      instructions?: string;
    }>
  | Readonly<{ type: "score"; levels: readonly string[]; instructions?: string }>
  | Readonly<{ type: "boolean"; instructions: string }>;

export interface DecisionRequest {
  readonly alias: string;
  /** Producer's versioned prompt name, independent of the gateway routing policy. */
  readonly promptVersion?: string;
  /** Caller-chosen attempt identity, repeated in the call record. */
  readonly callId: string;
  readonly attribution: ModelAttribution;
  /** The facts the question is decided against, as text. */
  readonly state: string;
  readonly question: DecisionQuestion;
  /**
   * Further named questions decided in the same call, against the same state (issue 271). Names
   * match `^[a-z][a-z0-9_]{0,63}$` and never `q`, the primary question's name. Each is answered in
   * the outcome's `answers` under its name.
   */
  readonly questions?: Readonly<Record<string, DecisionQuestion>>;
  /**
   * The most output tokens the provider may answer with, a positive integer. The adapter sends it
   * with the call, so the provider enforces it; a caller pricing a call's worst case passes it.
   */
  readonly maxOutputTokens?: number;
  /**
   * The most UTF-8 bytes the provider-facing request may hold, a positive integer: the exact body
   * the adapter would send, with every key, type and option in the provider's own shape. A larger
   * request is refused `input_too_large` before any provider call. Each input token is at least
   * one byte of that body, so a caller pricing a call's worst case bounds its input with it.
   */
  readonly maxInputBytes?: number;
  /** Local mode only, as for a generated call: the spend host keeps this caller's costs apart too. */
  readonly spendFor?: "referee";
}

/** `confidence` is the model's probability for its answer, or null when it reported none. */
export type DecisionAnswer =
  | Readonly<{ type: "choice"; label: string; confidence: number | null }>
  | Readonly<{ type: "score"; label: string; score: number; confidence: number | null }>
  | Readonly<{ type: "boolean"; label: "true" | "false"; confidence: number | null }>;

/** One record per decide call; `null` means unknown, not zero. */
export interface DecisionCallRecord {
  readonly callId: string;
  readonly alias: string;
  readonly policyVersion: string;
  readonly attribution: ModelAttribution;
  /** The alias's configured model name. */
  readonly model: string;
  /** The model the provider reported serving, when it reported one. */
  readonly responseModel: string | null;
  readonly outcome: "completed" | ModelFailureCode;
  readonly label: string | null;
  readonly confidence: number | null;
  readonly latencyMs: number;
  /** Measured cost; 0 only when the call provably billed nothing, null when unknown. */
  readonly costMicrousd: number | null;
  /** The per-call ceiling reserved before the call; 0 when it was refused before reserving. */
  readonly reservedMicrousd: number;
  readonly requestSha256: string;
  /**
   * Whether the call was sent to the provider. False for a refusal before it (input too large,
   * breaker open, budget, cancelled first): that call used nothing.
   */
  readonly providerCalled: boolean;
  /** The provider's reported input and output tokens; 0 when not called, null when unknown. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** The breaker changes this call caused on its route, in order; absent when it caused none. */
  readonly breakerTransitions?: readonly BreakerTransition[];
}

export type DecisionOutcome =
  | Readonly<{
      status: "completed";
      value: DecisionAnswer;
      /** The answers to the request's named `questions`, by name; absent without them. */
      answers?: Readonly<Record<string, DecisionAnswer>>;
      record: DecisionCallRecord;
    }>
  | Readonly<{
      status: "failed";
      code: ModelFailureCode;
      retryable: boolean;
      /** The provider selected a label outside the primary choice menu. */
      invalidChoice?: true;
      record: DecisionCallRecord;
    }>;

/**
 * A decision alias. The model is configuration, never code: the free tier reached only some
 * models, and the choice among them is an operator's.
 */
export interface DecisionAliasDefinition {
  readonly alias: string;
  readonly policyVersion: string;
  readonly route: ModelRoute;
  /** False when the alias builder has no price; omitted for existing explicitly priced routes. */
  readonly priceConfigured?: boolean;
  /** Maximum options per choice, including abstention when offered. */
  readonly maxOptions?: number;
  /** Largest request the alias accepts, in UTF-8 bytes of state and options. */
  readonly maxInputBytes: number;
  readonly timeoutMs: number;
  /** The most one call may cost; reserved before the call and settled after it. */
  readonly maxCostMicrousd: number;
}

/** What the gateway asks a decision adapter for. Provider types stay behind the adapter. */
export interface DecisionCall {
  /** Local diagnostics only, never sent to the provider. */
  readonly attribution?: Pick<ModelAttribution, "traceId" | "commandId">;
  readonly route: ModelRoute;
  readonly state: string;
  readonly question: DecisionQuestion;
  readonly questions?: Readonly<Record<string, DecisionQuestion>>;
  /** The principal's pseudonymous safety identifier; absent when the call has no principal. */
  readonly safetyIdentifier?: string;
  /** The request's output cap, sent to the provider; absent, the provider's own default. */
  readonly maxOutputTokens?: number;
  /**
   * The most bytes the request body the adapter sends may hold. The adapter measures the body it
   * would send and refuses a larger one with `input_too_large`, billing nothing, before any call.
   */
  readonly maxInputBytes?: number;
  readonly signal: AbortSignal;
}

export interface DecisionAdapterResult {
  readonly answer: DecisionAnswer;
  /** One answer per named question of the call; a missing one fails the call. */
  readonly answers?: Readonly<Record<string, DecisionAnswer>>;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  /** Cost the gateway itself reported, in USD, when it reported one. */
  readonly reportedCostUsd: number | null;
  readonly responseModel: string | null;
}

/** Evidence for accounting when validation rejects a provider response. */
export class DecisionResponseFailure extends ProviderFailure {
  constructor(
    failure: ProviderFailure,
    readonly responseModel: string | null,
    readonly answer: DecisionAnswer | undefined,
    readonly invalidChoice = false,
  ) {
    super(failure.kind, failure.httpStatus, failure.retryable, failure.billing);
  }
}

export interface DecisionAdapter {
  /** A local script needs neither a credential nor a paid dispatch reservation. */
  readonly scripted?: true;
  /** Throws a `ProviderFailure` for a classified fault. */
  decide(call: DecisionCall): Promise<DecisionAdapterResult>;
}

/**
 * An alias for one decision model, built from configuration. Prices are optional: when the gateway
 * reports a cost it is used, otherwise configured prices and reported tokens determine cost.
 * With neither a reported cost nor a configured price, cost remains unknown.
 */
export function decisionAlias(config: {
  readonly provider?: "scripted" | "vercel-ai-gateway" | "openrouter";
  readonly alias: string;
  readonly model: string;
  readonly credential?: string | null;
  readonly baseURL?: string;
  readonly maxInputBytes?: number;
  readonly maxOptions?: number;
  readonly timeoutMs?: number;
  readonly maxCostMicrousd?: number;
  readonly priceUsdPerMTok?: Readonly<{ input: number; output: number }>;
}): DecisionAliasDefinition {
  const provider = config.provider ?? "vercel-ai-gateway";
  return {
    alias: config.alias,
    policyVersion: `${config.alias}@1`,
    priceConfigured: config.priceUsdPerMTok !== undefined,
    route: {
      id: `${provider}/${config.model}`,
      provider,
      model: config.model,
      credential:
        provider === "scripted"
          ? null
          : config.credential === undefined
            ? (provider === "openrouter" ? MODEL_GATEWAYS.openrouter : MODEL_GATEWAYS.vercel)
                .credential
            : config.credential,
      ...(config.baseURL === undefined ? {} : { baseURL: config.baseURL }),
      priceUsdPerMTok: config.priceUsdPerMTok ?? { input: 0, output: 0 },
    },
    // Decisions: 8 KiB of state, a 5 s bound (measured p95 stayed under 650 ms) and a $0.001 ceiling
    // per call (measured cost per answer was at most $0.00015) keep one shadow call small.
    maxInputBytes: config.maxInputBytes ?? 8192,
    ...(config.maxOptions !== undefined && { maxOptions: config.maxOptions }),
    timeoutMs: config.timeoutMs ?? 5000,
    maxCostMicrousd: config.maxCostMicrousd ?? 1000,
  };
}
