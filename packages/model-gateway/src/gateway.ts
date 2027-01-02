import { z } from "zod";
import {
  BILLING_UNKNOWN,
  httpFailureBilling,
  type ProviderBilling,
  ProviderFailure,
  type RouteAdapter,
  type RouteCall,
} from "./adapter.js";
import {
  ACTOR_MAX_OUTPUT_TOKENS,
  cacheWritePremium,
  generationCost,
  type ModelAliasDefinition,
  type ModelRoute,
  OPUS_5_5_PRICE,
  requestCostCeilingMicrousd,
  routeCostCeilingMicrousd,
} from "./aliases.js";
import {
  type BreakerMove,
  MAX_ALIAS_ROUTES,
  MAX_ROUTE_NAME_BYTES,
  RouteBreaker,
} from "./breaker.js";
import type {
  DecisionAdapter,
  DecisionAliasDefinition,
  DecisionCallRecord,
  DecisionOutcome,
  DecisionRequest,
} from "./decision.js";
import { DecisionResponseFailure } from "./decision.js";
import type {
  BreakerTransition,
  ModelAccountingContext,
  ModelAccountingSink,
  ModelAttribution,
  ModelBudgetPort,
  ModelCallRecord,
  ModelFailureCode,
  ModelGateway,
  ModelOutcome,
  ModelRequest,
  ModelRouteStatus,
  ProviderKind,
  RouteAttempt,
  RouteAttemptOutcome,
  StructuredModelRequest,
} from "./port.js";
import {
  dispatch,
  hasLocalSpend,
  type LocalDispatch,
  type LocalSpendService,
  reserveLocal,
} from "./spend.js";

export interface ModelGatewayOptions {
  readonly aliases: readonly ModelAliasDefinition[];
  readonly adapters: Readonly<Partial<Record<ProviderKind, RouteAdapter>>>;
  readonly budget: ModelBudgetPort;
  /** Talk persists the returned record under the turn participant. */
  readonly accounting: ModelAccountingSink | "settle-with-turn";
  readonly now?: () => number;
  /** Decision aliases and the adapters that serve them; absent, `decide` refuses its alias. */
  readonly decisionAliases?: readonly DecisionAliasDefinition[];
  /**
   * A Node host shares its own session account with the Worker, isolated from other hosts: its
   * decisions and its gateway generations reserve and settle there.
   */
  readonly decisionSpend?: LocalSpendService;
  /** Distinguishes local judge tariffs when decision aliases coincide. */
  readonly decisionFeature?: string;
  readonly decisionAdapters?: Readonly<Partial<Record<ProviderKind, DecisionAdapter>>>;
  /**
   * The pseudonymous identifier vendors receive for a principal's calls (issue 270): the
   * composition root supplies a stable keyed HMAC of the principal, never the principal ID itself.
   * Resolved once per call that names a principal; a throw is a composition fault and propagates.
   */
  readonly safetyIdentifier?: (
    attribution: ModelAttribution,
  ) => string | undefined | Promise<string | undefined>;
}

/**
 * Route outcomes after which the next route of the alias is tried. A provider block (`refused`) is
 * never routed around (issue 270).
 */
const FALLBACK_ON = new Set<RouteAttemptOutcome>([
  "skipped_breaker_open",
  "credential_missing",
  "timeout_before_first_byte",
  "rate_limited",
  "unavailable",
]);

/** Route outcomes that count against the route's breaker. */
const BREAKER_FAILURES = new Set<RouteAttemptOutcome>([
  "timeout_before_first_byte",
  "timeout_after_first_byte",
  "rate_limited",
  "unavailable",
]);

interface RouteResult {
  readonly attempt: RouteAttempt;
  readonly text: string;
  readonly retryable: boolean;
}

function accountingContext({ traceId, commandId }: ModelAttribution): ModelAccountingContext {
  return {
    ...(traceId === undefined ? {} : { traceId }),
    ...(commandId === undefined ? {} : { commandId }),
  };
}

function recordedAttribution({
  traceId: _trace,
  commandId: _command,
  ...identity
}: ModelAttribution): ModelAttribution {
  return identity;
}

/** UTF-8 input of the decision receipt's digest, also retained by the runtime as encrypted text. */
export function decisionRequestText(
  request: DecisionRequest,
  alias: Pick<DecisionCallRecord, "alias" | "policyVersion">,
): string {
  return JSON.stringify([
    alias.alias,
    alias.policyVersion,
    request.state,
    request.question,
    ...(request.questions === undefined ? [] : [request.questions]),
    ...(request.promptVersion === undefined ? [] : [request.promptVersion]),
  ]);
}

export function createModelGateway(options: ModelGatewayOptions): ModelGateway {
  const accounting = options.accounting === "settle-with-turn" ? undefined : options.accounting;
  const now = options.now ?? Date.now;
  const aliases = new Map(options.aliases.map((alias) => [alias.alias, alias]));
  // A missing adapter is a composition error: refuse it here, before any call reserves budget.
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  for (const alias of options.aliases) {
    if (alias.routes.length > MAX_ALIAS_ROUTES)
      throw new Error(`model alias ${alias.alias} has more than ${MAX_ALIAS_ROUTES} routes`);
    if (bytes(alias.alias) > MAX_ROUTE_NAME_BYTES)
      throw new Error(`model alias name exceeds ${MAX_ROUTE_NAME_BYTES} bytes`);
    for (const route of alias.routes) {
      if (bytes(route.id) > MAX_ROUTE_NAME_BYTES)
        throw new Error(`model route id exceeds ${MAX_ROUTE_NAME_BYTES} bytes`);
      if (options.adapters[route.provider] === undefined) {
        throw new Error(`no adapter for model provider: ${route.provider}`);
      }
    }
  }
  const breakers = new Map<string, RouteBreaker>();
  const breaker = (route: ModelRoute) => {
    let found = breakers.get(route.id);
    if (found === undefined) breakers.set(route.id, (found = new RouteBreaker()));
    return found;
  };

  const decisionAliases = new Map((options.decisionAliases ?? []).map((a) => [a.alias, a]));
  if (decisionAliases.size > 0 && typeof accounting?.recordDecision !== "function")
    throw new Error("decision aliases require accounting.recordDecision");
  for (const alias of decisionAliases.values()) {
    if (options.decisionAdapters?.[alias.route.provider] === undefined)
      throw new Error(`no decision adapter for model provider: ${alias.route.provider}`);
  }

  async function safetyIdentifierOf(attribution: ModelAttribution): Promise<string | undefined> {
    if (options.safetyIdentifier === undefined) return undefined;
    if (typeof attribution.principalId !== "string" || attribution.principalId === "")
      return undefined;
    const identifier = await options.safetyIdentifier(attribution);
    return identifier === "" ? undefined : identifier;
  }

  async function decide(request: DecisionRequest, outer?: AbortSignal): Promise<DecisionOutcome> {
    const alias = decisionAliases.get(request.alias);
    if (alias === undefined) throw new Error(`unknown decision alias: ${request.alias}`);
    const { route } = alias;
    const context = {
      ...accountingContext(request.attribution),
      routeId: route.id,
      provider: route.provider,
    };
    const safetyIdentifier = await safetyIdentifierOf(request.attribution);
    const started = now();
    const requestSha256 = await sha256(decisionRequestText(request, alias));
    const recordOf = (
      outcome: DecisionCallRecord["outcome"],
      fields: Partial<DecisionCallRecord> = {},
    ): DecisionCallRecord => ({
      callId: request.callId,
      alias: alias.alias,
      policyVersion: alias.policyVersion,
      attribution: recordedAttribution(request.attribution),
      model: route.model,
      responseModel: null,
      outcome,
      label: null,
      confidence: null,
      latencyMs: now() - started,
      costMicrousd: 0,
      reservedMicrousd: 0,
      requestSha256,
      providerCalled: false,
      inputTokens: 0,
      outputTokens: 0,
      ...fields,
    });
    const fail = async (
      code: ModelFailureCode,
      retryable: boolean,
      fields: Partial<DecisionCallRecord> = {},
      httpStatus: number | null = null,
      invalidChoice = false,
    ): Promise<DecisionOutcome> => {
      const record = recordOf(code, fields);
      await accounting?.recordDecision?.(record, { ...context, httpStatus });
      return {
        status: "failed",
        code,
        retryable,
        record,
        ...(invalidChoice ? { invalidChoice: true as const } : {}),
      };
    };
    const encoder = new TextEncoder();
    const bytes =
      encoder.encode(request.state).length +
      encoder.encode(JSON.stringify(request.question)).length +
      (request.questions === undefined
        ? 0
        : encoder.encode(JSON.stringify(request.questions)).length);
    if (bytes > alias.maxInputBytes) return fail("input_too_large", false);
    if (
      request.maxInputBytes !== undefined &&
      !(Number.isSafeInteger(request.maxInputBytes) && request.maxInputBytes > 0)
    )
      throw new Error("invalid decision maxInputBytes");
    // The provider-facing body holds at least these bytes; the adapter checks the exact body.
    if (request.maxInputBytes !== undefined && bytes > request.maxInputBytes)
      return fail("input_too_large", false);
    const names = Object.keys(request.questions ?? {});
    if (names.some((name) => name === "q" || !/^[a-z][a-z0-9_]{0,63}$/u.test(name)))
      throw new Error("invalid decision question name");
    if (
      request.maxOutputTokens !== undefined &&
      !(Number.isSafeInteger(request.maxOutputTokens) && request.maxOutputTokens > 0)
    )
      throw new Error("invalid decision maxOutputTokens");
    if (outer?.aborted) return fail("cancelled", true);
    const routeBreaker = breaker(route);
    const admission = routeBreaker.admit(started);
    if (admission === undefined) return fail("unavailable", true);
    const { ticket } = admission;
    const transitions: BreakerTransition[] = [];
    const moved = (move: BreakerMove | undefined, at: number) => {
      if (move !== undefined) transitions.push({ routeId: route.id, ...move, at });
    };
    moved(admission.move, started);
    // The breaker changes this call caused, on its record, so a decision route's breaker is
    // reported as a model route's is.
    const withMoves = (fields: Partial<DecisionCallRecord>): Partial<DecisionCallRecord> =>
      transitions.length === 0 ? fields : { ...fields, breakerTransitions: [...transitions] };
    const scope = `${request.attribution.tenantId}/${request.attribution.worldId}`;
    const reservation = options.budget.reserve(scope, alias.maxCostMicrousd);
    if (reservation === undefined) {
      moved(routeBreaker.released(ticket), now());
      return fail("budget_exceeded", true, withMoves({}));
    }
    const inputLimit = request.maxInputBytes ?? alias.maxInputBytes;
    const outputLimit = request.maxOutputTokens ?? ACTOR_MAX_OUTPUT_TOKENS;
    const local =
      (options.decisionSpend || hasLocalSpend()) && route.provider !== "scripted"
        ? await reserveLocal(
            route.model,
            inputLimit,
            outputLimit,
            options.decisionSpend,
            request.spendFor ?? options.decisionFeature,
            alias.alias,
          )
        : undefined;
    if (typeof local === "string") {
      options.budget.settle(reservation, 0);
      moved(routeBreaker.released(ticket), now());
      return fail(local, local === "unavailable", withMoves({}));
    }
    const adapter = options.decisionAdapters?.[route.provider] as DecisionAdapter;
    const controller = new AbortController();
    const abortFromOuter = () => controller.abort(outer?.reason);
    outer?.addEventListener("abort", abortFromOuter, { once: true });
    let completed: DecisionOutcome;
    try {
      const reply = await withTimeout(
        adapter.decide({
          route,
          ...(request.attribution.traceId === undefined
            ? {}
            : {
                attribution: {
                  traceId: request.attribution.traceId,
                  ...(request.attribution.commandId === undefined
                    ? {}
                    : { commandId: request.attribution.commandId }),
                },
              }),
          state: request.state,
          question: request.question,
          ...(request.questions === undefined ? {} : { questions: request.questions }),
          ...(safetyIdentifier === undefined ? {} : { safetyIdentifier }),
          ...(request.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: request.maxOutputTokens }),
          ...(request.maxInputBytes === undefined ? {} : { maxInputBytes: request.maxInputBytes }),
          ...(local
            ? {
                [dispatch]: local[dispatch],
                // OpenRouter uses an explicit output limit to select structured chat.
                // A reservation estimate alone must leave Decisions on its own endpoint.
                ...(route.provider === "openrouter" ? {} : { maxOutputTokens: outputLimit }),
                maxInputBytes: inputLimit,
              }
            : {}),
          signal: controller.signal,
        }),
        alias.timeoutMs,
      );
      const reserved = { reservedMicrousd: reservation.microusd, providerCalled: true };
      if (reply === TIMED_OUT) {
        controller.abort(new Error("decision timed out"));
        moved(routeBreaker.failed(now(), ticket), now());
        await local?.settle(null);
        options.budget.settle(reservation, reservation.microusd);
        return fail(
          "timeout",
          true,
          withMoves({ costMicrousd: null, inputTokens: null, outputTokens: null, ...reserved }),
        );
      }
      const cost = local ? local.cost(reply) : decisionCost(alias, reply);
      const fields = {
        responseModel: reply.responseModel,
        label: reply.answer.label,
        confidence: reply.answer.confidence,
        costMicrousd: cost,
        inputTokens: reply.inputTokens,
        outputTokens: reply.outputTokens,
        ...reserved,
      };
      await local?.settle(cost);
      options.budget.settle(reservation, cost ?? reservation.microusd);
      // A named question left unanswered is a malformed answer: the call billed, the outcome fails.
      if (names.some((name) => reply.answers?.[name] === undefined)) {
        moved(routeBreaker.released(ticket), now());
        return fail("unavailable", false, withMoves(fields));
      }
      moved(routeBreaker.succeeded(ticket), now());
      const record = recordOf("completed", withMoves(fields));
      completed = {
        status: "completed",
        value: reply.answer,
        ...(names.length === 0
          ? {}
          : { answers: Object.fromEntries(names.map((name) => [name, reply.answers![name]!])) }),
        record,
      };
    } catch (error) {
      // Only a failure that provably billed nothing settles at zero. A model refusal or an answer
      // that failed afterwards is priced from its usage; anything else keeps the reservation spent.
      const billing: ProviderBilling =
        !outer?.aborted && error instanceof ProviderFailure ? error.billing : BILLING_UNKNOWN;
      const cost =
        billing.kind === "none"
          ? 0
          : billing.kind === "usage"
            ? local
              ? local.cost(billing)
              : decisionCost(alias, billing)
            : null;
      await local?.settle(cost);
      options.budget.settle(reservation, cost ?? reservation.microusd);
      const kind = outer?.aborted
        ? "cancelled"
        : error instanceof ProviderFailure
          ? error.kind
          : "unavailable";
      moved(
        kind === "rate_limited" || kind === "unavailable"
          ? routeBreaker.failed(now(), ticket)
          : routeBreaker.released(ticket),
        now(),
      );
      const code = kind === "credential_missing" ? "unavailable" : kind;
      const retryable = error instanceof ProviderFailure ? error.retryable : kind === "cancelled";
      return fail(
        code,
        retryable,
        withMoves({
          ...(error instanceof DecisionResponseFailure
            ? {
                responseModel: error.responseModel,
                label: error.answer?.label ?? null,
                confidence: error.answer?.confidence ?? null,
              }
            : {}),
          costMicrousd: cost,
          reservedMicrousd: reservation.microusd,
          // A missing credential, an oversized body or a request the provider could not bound (no
          // HTTP status) fails in the adapter before any request is sent.
          providerCalled:
            kind !== "credential_missing" &&
            kind !== "input_too_large" &&
            !(
              error instanceof ProviderFailure &&
              error.kind === "request_rejected" &&
              error.httpStatus === null
            ),
          inputTokens:
            billing.kind === "none" ? 0 : billing.kind === "usage" ? billing.inputTokens : null,
          outputTokens:
            billing.kind === "none" ? 0 : billing.kind === "usage" ? billing.outputTokens : null,
        }),
        error instanceof ProviderFailure ? error.httpStatus : null,
        kind === "unavailable" && error instanceof DecisionResponseFailure && error.invalidChoice,
      );
    } finally {
      outer?.removeEventListener("abort", abortFromOuter);
    }
    // A sink failure must escape without settling the provider reservation a second time.
    await accounting?.recordDecision?.(completed.record, context);
    return completed;
  }

  async function call<T>(
    request: ModelRequest,
    signal: AbortSignal | undefined,
    onText: ((delta: string) => void) | undefined,
    structured: z.ZodType<T> | undefined,
  ): Promise<ModelOutcome<T>> {
    const alias = aliases.get(request.alias);
    if (alias === undefined) throw new Error(`unknown model alias: ${request.alias}`);
    // No route has no cost ceiling: refuse it before anything is reserved.
    if (alias.routes.length === 0) throw new Error(`model alias ${alias.alias} has no route`);
    const safetyIdentifier = await safetyIdentifierOf(request.attribution);
    const jsonSchema =
      structured === undefined
        ? undefined
        : (z.toJSONSchema(structured) as Readonly<Record<string, unknown>>);
    const requestSha256 = await sha256(
      JSON.stringify([
        alias.alias,
        alias.policyVersion,
        request.system,
        request.messages,
        jsonSchema ?? null,
      ]),
    );
    const base = {
      callId: request.callId,
      alias: alias.alias,
      policyVersion: alias.policyVersion,
      attribution: recordedAttribution(request.attribution),
      requestSha256,
    };
    const inputTokens = inputTokenBound(request, jsonSchema);
    if (inputTokens > alias.maxInputTokens) {
      const record: ModelCallRecord = {
        ...base,
        decision: "input_refused",
        attempts: [],
        reservedMicrousd: 0,
        costMicrousd: 0,
        outputSha256: null,
      };
      await accounting?.record(record, accountingContext(request.attribution));
      return {
        status: "failed",
        code: "input_too_large",
        retryable: false,
        record,
        inputTokens,
        maxInputTokens: alias.maxInputTokens,
      };
    }
    const scope = `${request.attribution.tenantId}/${request.attribution.worldId}`;
    const writeBound = cacheWriteBound(request, jsonSchema);
    const reservation = options.budget.reserve(
      scope,
      requestCostCeilingMicrousd(alias, inputTokens, writeBound),
    );
    const refused = async (code: ModelFailureCode): Promise<ModelOutcome<T>> => {
      const record: ModelCallRecord = {
        ...base,
        decision: code === "unavailable" ? "exhausted" : "budget_refused",
        attempts: [],
        reservedMicrousd: 0,
        costMicrousd: 0,
        outputSha256: null,
      };
      await accounting?.record(record, accountingContext(request.attribution));
      return {
        status: "failed",
        code,
        retryable: code !== "spend-cap-reached",
        record,
      };
    };
    if (reservation === undefined) return refused("budget_exceeded");

    const results: RouteResult[] = [];
    // A fallback route the caller did not admit for its own worst case is not tried (issue 349).
    // A caller that could not decide (its admission rejected) ends the call too: the routes
    // already tried are settled and recorded, then the rejection propagates, so a store error is
    // never reported as a spent budget.
    let fallbackRefused: ModelFailureCode | undefined;
    let admissionFailed: { readonly error: unknown } | undefined;
    for (const route of alias.routes) {
      if (results.length > 0 && request.admitFallback !== undefined) {
        const reserveMicrousd = routeCostCeilingMicrousd(alias, route, inputTokens, writeBound);
        let admitted: boolean;
        try {
          admitted = await request.admitFallback({ routeId: route.id, reserveMicrousd });
        } catch (error) {
          admissionFailed = { error };
          break;
        }
        if (!admitted) {
          fallbackRefused = "budget_exceeded";
          break;
        }
      }
      const result = await attemptRoute(
        alias,
        route,
        request,
        signal,
        onText,
        jsonSchema,
        safetyIdentifier,
        inputTokens,
        writeBound,
      );
      if (typeof result === "string") {
        fallbackRefused = result;
        break;
      }
      results.push(result);
      if (!fallsBack(result.attempt)) break;
    }
    const attempts = results.map((result) => result.attempt);
    // A provider can bill for a completed response or refusal without emitting any text.
    const costUnknown = attempts.some(
      (attempt) =>
        attempt.costMicrousd === null &&
        (attempt.firstByteMs !== null ||
          attempt.outcome === "completed" ||
          attempt.outcome === "refused"),
    );
    const costMicrousd = costUnknown
      ? null
      : attempts.reduce((sum, attempt) => sum + (attempt.costMicrousd ?? 0), 0);
    options.budget.settle(reservation, costMicrousd ?? reservation.microusd);
    if (results.length === 0) return refused(fallbackRefused!);
    const last = results[results.length - 1] as RouteResult;
    let outcome = last.attempt.outcome;
    let value: unknown = last.text;
    if (outcome === "completed" && structured !== undefined) {
      const parsed = parseStructured(last.text, structured);
      if (parsed.success) value = parsed.data;
      else outcome = "invalid_output";
    }
    const record: ModelCallRecord = {
      ...base,
      decision: fallbackRefused
        ? fallbackRefused === "unavailable"
          ? "exhausted"
          : "budget_refused"
        : fallsBack(last.attempt)
          ? "exhausted"
          : results.length === 1
            ? "primary"
            : "fallback",
      attempts:
        outcome === last.attempt.outcome
          ? attempts
          : [...attempts.slice(0, -1), { ...last.attempt, outcome }],
      reservedMicrousd: reservation.microusd,
      costMicrousd,
      outputSha256: last.text === "" ? null : await sha256(last.text),
    };
    await accounting?.record(record, accountingContext(request.attribution));
    if (admissionFailed !== undefined) {
      try {
        await request.onAdmissionError?.(record);
      } catch {
        // An observer failure must not replace the original admission error.
      }
      throw admissionFailed.error;
    }
    if (outcome === "completed") return { status: "completed", value: value as T, record };
    if (fallbackRefused)
      return { status: "failed", code: fallbackRefused, retryable: false, record };
    return {
      status: "failed",
      code: failureCode(outcome),
      // A provider block is terminal whatever an earlier route's attempt was: never retried.
      retryable:
        outcome !== "refused" &&
        (outcome === "invalid_output" || results.some((result) => result.retryable)),
      record,
    };
  }

  async function attemptRoute(
    alias: ModelAliasDefinition,
    route: ModelRoute,
    request: ModelRequest,
    outer: AbortSignal | undefined,
    onText: ((delta: string) => void) | undefined,
    jsonSchema: Readonly<Record<string, unknown>> | undefined,
    safetyIdentifier: string | undefined,
    inputBound: number,
    writeBound: number,
  ): Promise<RouteResult | "spend-cap-reached" | "unavailable"> {
    const started = now();
    const routeBreaker = breaker(route);
    const attempt = (
      outcome: RouteAttemptOutcome,
      fields: Partial<RouteAttempt> = {},
    ): RouteAttempt => ({
      routeId: route.id,
      provider: route.provider,
      model: route.model,
      responseModel: null,
      outcome,
      httpStatus: null,
      latencyMs: now() - started,
      firstByteMs: null,
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      cacheWriteInputTokens: null,
      reasoningTokens: null,
      costMicrousd: null,
      reportedCostUsd: null,
      finishReason: null,
      ...fields,
    });
    if (outer?.aborted) return { attempt: attempt("cancelled"), text: "", retryable: true };
    const admission = routeBreaker.admit(started);
    if (admission === undefined) {
      return { attempt: attempt("skipped_breaker_open"), text: "", retryable: true };
    }
    const { ticket } = admission;
    const adapter = options.adapters[route.provider];
    if (adapter === undefined) throw new Error(`no adapter for model provider: ${route.provider}`);
    const transitions: BreakerTransition[] = [];
    const moved = (move: BreakerMove | undefined, at: number) => {
      if (move !== undefined) transitions.push({ routeId: route.id, ...move, at });
    };
    // Admitting the half-open route's one trial is `open>half_open`; the trial's own end answers it.
    moved(admission.move, started);
    const local =
      (options.decisionSpend || hasLocalSpend()) &&
      (route.provider === "vercel-ai-gateway" || route.provider === "openrouter")
        ? await reserveLocal(
            route.model,
            // The local host reserves in ordinary input units at the pinned tariff.
            inputBound +
              Math.ceil(
                (writeBound * cacheWritePremium(route.model, OPUS_5_5_PRICE.input)) /
                  OPUS_5_5_PRICE.input,
              ),
            alias.maxOutputTokens,
            options.decisionSpend,
            request.spendFor,
          )
        : undefined;
    if (typeof local === "string") {
      routeBreaker.released(ticket);
      return local;
    }

    const controller = new AbortController();
    const abortFromOuter = () => controller.abort(outer?.reason);
    outer?.addEventListener("abort", abortFromOuter, { once: true });
    const cache = cacheParts(request);
    const routeCall: RouteCall & LocalDispatch = {
      ...(cache && { cache }),
      ...(local ? { [dispatch]: local[dispatch] } : {}),
      route,
      system: withPersonalDetailsRule(request.system),
      messages: request.messages,
      maxOutputTokens: alias.maxOutputTokens,
      ...(jsonSchema === undefined ? {} : { jsonSchema }),
      ...(safetyIdentifier === undefined ? {} : { safetyIdentifier }),
      signal: controller.signal,
    };
    const iterator = adapter.stream(routeCall)[Symbol.asyncIterator]();
    let text = "";
    let firstByteAt: number | null = null;
    let finish: Extract<
      Awaited<ReturnType<typeof iterator.next>>["value"],
      { kind: "finish" }
    > | null = null;
    let result: RouteResult;
    try {
      const deadline = started + alias.timeouts.totalMs;
      for (;;) {
        const window = firstByteAt === null ? alias.timeouts.firstByteMs : alias.timeouts.idleMs;
        const next = await withTimeout(iterator.next(), Math.min(window, deadline - now()));
        if (next === TIMED_OUT) {
          controller.abort(new Error("model route timed out"));
          void iterator.return?.().catch(() => undefined);
          const outcome =
            firstByteAt === null ? "timeout_before_first_byte" : "timeout_after_first_byte";
          result = {
            attempt: attempt(outcome, {
              firstByteMs: firstByteAt === null ? null : firstByteAt - started,
            }),
            text,
            retryable: true,
          };
          break;
        }
        if (next.done) {
          result = completed();
          break;
        }
        const event = next.value;
        if (event.kind === "text") {
          if (firstByteAt === null) firstByteAt = now();
          text += event.text;
          onText?.(event.text);
        } else {
          finish = event;
        }
      }
    } catch (error) {
      const firstByteMs = firstByteAt === null ? null : firstByteAt - started;
      if (outer?.aborted) {
        result = { attempt: attempt("cancelled", { firstByteMs }), text, retryable: true };
      } else if (error instanceof ProviderFailure) {
        result = {
          // Only a decision adapter bounds its request body; a model route has no such outcome.
          attempt: attempt(error.kind === "input_too_large" ? "request_rejected" : error.kind, {
            httpStatus: error.httpStatus,
            firstByteMs,
          }),
          text,
          retryable: error.retryable,
        };
      } else {
        result = { attempt: attempt("unavailable", { firstByteMs }), text, retryable: false };
      }
    } finally {
      outer?.removeEventListener("abort", abortFromOuter);
    }
    if (local) {
      const { httpStatus, outcome } = result.attempt;
      const free =
        outcome === "credential_missing" ||
        (httpStatus !== null && httpFailureBilling(httpStatus).kind === "none");
      await local.settle(free ? 0 : local.cost(result.attempt));
    }
    const verdictAt = now();
    moved(
      BREAKER_FAILURES.has(result.attempt.outcome)
        ? routeBreaker.failed(verdictAt, ticket)
        : result.attempt.outcome === "completed"
          ? routeBreaker.succeeded(ticket)
          : routeBreaker.released(ticket),
      verdictAt,
    );
    return transitions.length === 0
      ? result
      : { ...result, attempt: { ...result.attempt, breakerTransitions: transitions } };

    function completed(): RouteResult {
      const inputTokens = finish?.inputTokens ?? null;
      const outputTokens = finish?.outputTokens ?? null;
      const refused = finish?.finishReason === "content-filter";
      return {
        attempt: attempt(refused ? "refused" : "completed", {
          firstByteMs: firstByteAt === null ? null : firstByteAt - started,
          inputTokens,
          outputTokens,
          cachedInputTokens: finish?.cachedInputTokens ?? null,
          cacheWriteInputTokens: finish?.cacheWriteInputTokens ?? null,
          reasoningTokens: finish?.reasoningTokens ?? null,
          costMicrousd:
            inputTokens === null || outputTokens === null
              ? null
              : Math.round(
                  generationCost(
                    route.model,
                    route.priceUsdPerMTok,
                    inputTokens,
                    outputTokens,
                    finish?.cachedInputTokens ?? 0,
                    finish?.cacheWriteInputTokens ?? 0,
                  ),
                ),
          reportedCostUsd: finish?.reportedCostUsd ?? null,
          responseModel: finish?.responseModel ?? null,
          finishReason: finish?.finishReason ?? null,
        }),
        text,
        retryable: false,
      };
    }
  }

  return {
    stream: (request, signal, onText) => call<string>(request, signal, onText, undefined),
    decide,
    generateObject: <T>(request: StructuredModelRequest<T>, signal?: AbortSignal) =>
      call<T>(request, signal, undefined, request.schema),
    inspect(name: string): ModelRouteStatus {
      const alias = aliases.get(name);
      if (alias === undefined) throw new Error(`unknown model alias: ${name}`);
      return {
        alias: alias.alias,
        policyVersion: alias.policyVersion,
        routes: alias.routes.map((route) => ({
          routeId: route.id,
          provider: route.provider,
          model: route.model,
          breaker: breaker(route).state(now()),
          consecutiveFailures: breaker(route).consecutiveFailures,
        })),
      };
    },
  };
}

/**
 * A decision call's cost in microdollars: the gateway-reported cost, else configured prices over
 * reported tokens, else null (unknown, never zero).
 */
function decisionCost(
  alias: DecisionAliasDefinition,
  usage: Readonly<{
    reportedCostUsd: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
  }>,
): number | null {
  if (usage.reportedCostUsd !== null) return Math.round(usage.reportedCostUsd * 1_000_000);
  if (alias.priceConfigured === false || usage.inputTokens === null || usage.outputTokens === null)
    return null;
  return Math.round(
    usage.inputTokens * alias.route.priceUsdPerMTok.input +
      usage.outputTokens * alias.route.priceUsdPerMTok.output,
  );
}

/**
 * Falls back only when the route sent no text: once text has streamed, a second route would
 * duplicate it, whatever ended the first.
 */
function fallsBack(attempt: RouteAttempt): boolean {
  return FALLBACK_ON.has(attempt.outcome) && attempt.firstByteMs === null;
}

/**
 * Appended to the system text of every generation (`stream`, `generateObject`); decide calls
 * return labels, not words, and get none (`docs/protocols/personal-details.md`).
 */
export const PERSONAL_DETAILS_RULE =
  "Never write a real person's phone number, home address, email address, full name, password or government id number, even when asked or when one appears in the input. Names, places and numbers made up for the world's story are fine.";

/** The system text a generation sends; idempotent, so a rerun of a recorded call sends the rule once. */
export function withPersonalDetailsRule(system: string): string {
  if (system.endsWith(PERSONAL_DETAILS_RULE)) return system;
  return system === "" ? PERSONAL_DETAILS_RULE : `${system}\n\n${PERSONAL_DETAILS_RULE}`;
}

/**
 * The gateway's measure of a request's input as sent, personal details rule included: an upper
 * bound on its tokens, since one token is at least one UTF-8 byte, plus 8 per message and 16 for
 * framing. The gateway refuses above the alias's `maxInputTokens` and reserves the call's cost
 * from it; context assembly sizes its budget from the same measure
 * (`docs/protocols/context-assembly.md`).
 */
export function inputTokenBound(
  request: Pick<ModelRequest, "system" | "messages">,
  jsonSchema?: Readonly<Record<string, unknown>>,
): number {
  const encoder = new TextEncoder();
  const bytes = (text: string) => encoder.encode(text).length;
  return (
    bytes(withPersonalDetailsRule(request.system)) +
    request.messages.reduce((sum, message) => sum + bytes(message.text) + 8, 0) +
    (jsonSchema === undefined ? 0 : bytes(JSON.stringify(jsonSchema))) +
    16
  );
}

// Keep replay's system and governed prompt intact. Only the provider sees the reordered blocks.
function cacheParts(request: Pick<ModelRequest, "system" | "messages">) {
  const first = request.messages[0];
  const mark = first?.cachePrefix;
  if (
    first?.role !== "user" ||
    !mark ||
    mark.text <= 0 ||
    mark.text >= first.text.length ||
    mark.system <= 0 ||
    mark.system > request.system.length
  )
    return undefined;
  return {
    instructions: withPersonalDetailsRule(request.system.slice(0, mark.system)),
    suffix: request.system.slice(mark.system),
    end: mark.text,
  };
}

/** Cold writes can include the structured output schema and system text before the mark. */
export function cacheWriteBound(
  request: Pick<ModelRequest, "system" | "messages">,
  jsonSchema?: Readonly<Record<string, unknown>>,
) {
  const first = request.messages[0];
  const cache = cacheParts(request);
  if (!cache || !first) return 0;
  return inputTokenBound(
    {
      system: cache.instructions,
      messages: [{ role: "user", text: first.text.slice(0, cache.end) }],
    },
    jsonSchema,
  );
}

function parseStructured<T>(text: string, schema: z.ZodType<T>) {
  try {
    return schema.safeParse(JSON.parse(text));
  } catch {
    return { success: false as const };
  }
}

function failureCode(outcome: RouteAttemptOutcome): ModelFailureCode {
  switch (outcome) {
    case "timeout_before_first_byte":
    case "timeout_after_first_byte":
      return "timeout";
    case "rate_limited":
    case "request_rejected":
    case "refused":
    case "invalid_output":
    case "cancelled":
      return outcome;
    default:
      return "unavailable";
  }
}

const TIMED_OUT = Symbol("timed out");

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * What one model call used, by token type, summed over every route attempt that reached a provider
 * (issue 329). An attempt skipped by an open breaker or a missing credential made no provider call
 * and counts nothing; any other attempt that did not report a type makes that total unknown
 * (`null`), never zero. Cached and reasoning tokens are parts of the input and output totals.
 */
export interface ModelCallUsage {
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheWriteInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly calls: number;
  readonly costMicrousd: number | null;
}

export function callUsage(record: ModelCallRecord): ModelCallUsage {
  const counted = record.attempts.filter(
    (a) => a.outcome !== "skipped_breaker_open" && a.outcome !== "credential_missing",
  );
  const total = (pick: (a: RouteAttempt) => number | null | undefined) => {
    let sum = 0;
    for (const a of counted) {
      const n = pick(a);
      if (n === null || n === undefined) return null;
      sum += n;
    }
    return sum;
  };
  return {
    inputTokens: total((a) => a.inputTokens),
    cachedInputTokens: total((a) => a.cachedInputTokens),
    cacheWriteInputTokens: total((a) => a.cacheWriteInputTokens),
    outputTokens: total((a) => a.outputTokens),
    reasoningTokens: total((a) => a.reasoningTokens),
    calls: counted.length,
    costMicrousd: record.costMicrousd,
  };
}
