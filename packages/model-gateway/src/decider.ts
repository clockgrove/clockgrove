import {
  httpFailureBilling,
  isRequestRejection,
  NOTHING_BILLED,
  type ProviderEvent,
  ProviderFailure,
  type RouteAdapter,
  type RouteCall,
} from "./adapter.js";
import type {
  DecisionAdapter,
  DecisionAdapterResult,
  DecisionAnswer,
  DecisionCall,
} from "./decision.js";

/** One scripted decision: an answer, or a fault the gateway must turn into an explicit state. */
export type ScriptedDecisionStep =
  | Readonly<{
      kind: "answer";
      answer: DecisionAnswer;
      /** The answers to the call's named questions, by name. */
      answers?: Readonly<Record<string, DecisionAnswer>>;
      costUsd?: number;
      /** The tokens the provider reported; unreported (null) when absent. */
      inputTokens?: number;
      outputTokens?: number;
      /** Simulated provider latency, awaited before the answer. */
      delayMs?: number;
      /** Held until this settles, before the answer: a test orders a straggler without wall time. */
      until?: Promise<unknown>;
    }>
  | Readonly<{ kind: "http"; status: number }>
  /** The model answered with a refusal; `costUsd` is the cost the gateway reported for it. */
  | Readonly<{ kind: "refusal"; costUsd?: number }>;

/** Route ID → exact final user message → pinned structured-output JSON text. */
export type ScriptedStructuredRoutes = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * The deterministic decider for tests, CI and evals. Each alias route plays its own finite script
 * in order; an exhausted script is a fault, never a fabricated answer.
 */
export class ScriptedDecider implements DecisionAdapter, RouteAdapter {
  private readonly scripts: Map<string, ScriptedDecisionStep[]>;
  private readonly structuredRoutes: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly calls: DecisionCall[] = [];
  readonly modelCalls: RouteCall[] = [];

  constructor(
    scripts: Readonly<Record<string, readonly ScriptedDecisionStep[]>>,
    structuredRoutes: ScriptedStructuredRoutes = {},
  ) {
    this.scripts = new Map(Object.entries(scripts).map(([route, steps]) => [route, [...steps]]));
    this.structuredRoutes = new Map(
      Object.entries(structuredRoutes).map(([route, fixtures]) => [
        route,
        new Map(Object.entries(fixtures)),
      ]),
    );
  }

  /** Play pinned structured output; the gateway still validates its caller's schema. */
  async *stream(call: RouteCall): AsyncIterable<ProviderEvent> {
    this.modelCalls.push(call);
    const lastMessage = call.messages.at(-1);
    const request = lastMessage?.role === "user" ? lastMessage.text : undefined;
    const output =
      request === undefined ? undefined : this.structuredRoutes.get(call.route.id)?.get(request);
    if (call.jsonSchema === undefined || output === undefined)
      throw new ProviderFailure("unavailable", null, false, NOTHING_BILLED);
    yield { kind: "text", text: output };
    yield {
      kind: "finish",
      finishReason: "stop",
      inputTokens: 0,
      outputTokens: 0,
      reportedCostUsd: 0,
      responseModel: call.route.model,
    };
  }

  async decide(call: DecisionCall): Promise<DecisionAdapterResult> {
    this.calls.push(call);
    const step = this.scripts.get(call.route.id)?.shift();
    // An exhausted script made no provider call.
    if (step === undefined) throw new ProviderFailure("unavailable", null, false, NOTHING_BILLED);
    if (step.kind === "http") {
      throw new ProviderFailure(
        step.status === 429
          ? "rate_limited"
          : isRequestRejection(step.status)
            ? "request_rejected"
            : "unavailable",
        step.status,
        step.status === 429 || step.status >= 500,
        httpFailureBilling(step.status),
      );
    }
    if (step.kind === "refusal")
      throw new ProviderFailure("refused", null, false, {
        kind: "usage",
        inputTokens: null,
        outputTokens: null,
        reportedCostUsd: step.costUsd ?? null,
      });
    if (step.delayMs !== undefined)
      await new Promise((resolve) => setTimeout(resolve, step.delayMs));
    if (step.until !== undefined) await step.until;
    return {
      answer: step.answer,
      ...(step.answers === undefined ? {} : { answers: step.answers }),
      inputTokens: step.inputTokens ?? null,
      outputTokens: step.outputTokens ?? null,
      reportedCostUsd: step.costUsd ?? null,
      responseModel: call.route.model,
    };
  }
}
