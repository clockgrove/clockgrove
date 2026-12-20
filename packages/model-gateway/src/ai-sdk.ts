// The only module that imports provider SDKs. Their types never leave it.

import { createAnthropic } from "@ai-sdk/anthropic";
import {
  createGateway,
  Experimental_DecisionRefusalError,
  embed,
  experimental_decide,
  jsonSchema,
  Output,
  streamText,
  transcribe,
} from "ai";
import {
  httpFailureBilling,
  isRequestRejection,
  NOTHING_BILLED,
  type ProviderBilling,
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
  DecisionQuestion,
} from "./decision.js";
import { DecisionResponseFailure } from "./decision.js";
import {
  EMBEDDING_ROUTE,
  type EmbeddingPort,
  type EmbeddingResult,
  normalizeEmbedding,
} from "./embedding.js";
import type {
  AudioTranscription,
  CredentialResolver,
  ProviderKind,
  TranscriptionPort,
} from "./port.js";
import { dispatch, hasLocalSpend, type LocalDispatch, sdkFetch } from "./spend.js";

/** Credential references resolve from the process environment only when a call is made. */
export const environmentCredentials: CredentialResolver = (reference) => {
  const value = globalThis.process?.env?.[reference];
  return value === undefined || value === "" ? undefined : value;
};

/**
 * One Vercel AI SDK adapter for both production providers: Vercel AI Gateway (which also routes
 * generation models) and Anthropic directly. Retries belong to the gateway, so the SDK makes none.
 */
export class AiSdkRouteAdapter implements RouteAdapter {
  constructor(
    private readonly credentials: CredentialResolver,
    private readonly fetch?: typeof globalThis.fetch,
  ) {}

  async *stream(call: RouteCall & LocalDispatch): AsyncIterable<ProviderEvent> {
    const { route } = call;
    const apiKey = route.credential === null ? undefined : this.credentials(route.credential);
    if (apiKey === undefined) throw new ProviderFailure("credential_missing", null, false);
    const fetch = sdkFetch(call, this.fetch);
    const settings = {
      apiKey,
      ...(hasLocalSpend() || route.baseURL === undefined ? {} : { baseURL: route.baseURL }),
      ...(fetch === undefined ? {} : { fetch }),
    };
    const model =
      route.provider === "anthropic"
        ? createAnthropic(settings)(route.model)
        : createGateway(settings)(route.model);
    const result = streamText({
      model,
      system: call.system,
      messages: call.messages.map((message) => ({ role: message.role, content: message.text })),
      maxOutputTokens: call.maxOutputTokens,
      maxRetries: 0,
      abortSignal: call.signal,
      // The SDK's default handler logs the error, which may hold provider response bodies.
      onError: () => undefined,
      ...safetyProviderOptions(route.provider, call.safetyIdentifier),
      ...(call.jsonSchema === undefined
        ? {}
        : { output: Output.object({ schema: jsonSchema(call.jsonSchema) }) }),
    });
    let finish: Extract<ProviderEvent, { kind: "finish" }> | undefined;
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") {
        yield { kind: "text", text: part.text };
      } else if (part.type === "finish-step") {
        finish = {
          kind: "finish",
          finishReason: part.finishReason,
          inputTokens: part.usage.inputTokens ?? null,
          outputTokens: part.usage.outputTokens ?? null,
          cachedInputTokens: part.usage.inputTokenDetails.cacheReadTokens ?? null,
          cacheWriteInputTokens: part.usage.inputTokenDetails.cacheWriteTokens ?? null,
          reasoningTokens: part.usage.outputTokenDetails.reasoningTokens ?? null,
          reportedCostUsd: reportedCost(part.providerMetadata),
          responseModel: part.response.modelId ?? null,
        };
      } else if (part.type === "error") {
        throw classify(part.error);
      } else if (part.type === "abort") {
        throw call.signal.reason ?? new Error("model call aborted");
      }
    }
    if (finish !== undefined) yield finish;
  }
}

/**
 * The decisions endpoint of Vercel AI Gateway, through the SDK's `decide`. One question per call,
 * answered as a label and a probability; retries belong to the caller, so the SDK makes none.
 */
export class AiSdkDecisionAdapter implements DecisionAdapter {
  constructor(
    private readonly credentials: CredentialResolver,
    private readonly fetch?: typeof globalThis.fetch,
  ) {}

  async decide(call: DecisionCall & LocalDispatch): Promise<DecisionAdapterResult> {
    const { route, question } = call;
    const apiKey = route.credential === null ? undefined : this.credentials(route.credential);
    if (apiKey === undefined)
      throw new ProviderFailure("credential_missing", null, false, NOTHING_BILLED);
    // The request's input bound is checked on the exact body the provider would receive, its
    // `q` key, `criteria` and envelope included, before that body leaves the process.
    let oversized = false;
    const limit = call.maxInputBytes;
    const send = sdkFetch(call, this.fetch);
    const fetch: typeof globalThis.fetch | undefined =
      limit === undefined
        ? send
        : async (url, init) => {
            const body = init?.body;
            if (typeof body !== "string" || new TextEncoder().encode(body).length > limit) {
              oversized = true;
              throw new ProviderFailure("input_too_large", null, false, NOTHING_BILLED);
            }
            return (send ?? globalThis.fetch)(url, init);
          };
    const provider = createGateway({
      apiKey,
      ...(call[dispatch] || hasLocalSpend() || route.baseURL === undefined
        ? {}
        : { baseURL: route.baseURL }),
      ...(fetch === undefined ? {} : { fetch }),
    });
    const questions = Object.fromEntries(
      Object.entries({ ...call.questions, q: question }).map(([name, item]) => [
        name,
        sdkQuestion(item),
      ]),
    );
    // The provider's own result, kept as it arrives: when the SDK then refuses it (a model refusal,
    // an answer that fails validation), its usage still says what the call billed.
    const model = provider.decision(route.model);
    let usage: ProviderBilling | undefined;
    let responseModel: string | null = null;
    let primary: DecisionAnswer | undefined;
    let invalidChoice = false;
    const observed: typeof model = {
      specificationVersion: model.specificationVersion,
      provider: model.provider,
      modelId: model.modelId,
      supportedQuestionTypes: model.supportedQuestionTypes,
      doDecide: async (options) => {
        const raw = await model.doDecide(options);
        // The SDK fills in modelId from the request when the provider omits its model.
        const body = raw.response?.body;
        responseModel =
          typeof body === "object" &&
          body !== null &&
          "model" in body &&
          typeof body.model === "string"
            ? body.model
            : null;
        const q = raw.answers.q;
        if (q?.type === question.type) {
          const answer = toAnswer(q);
          invalidChoice =
            question.type === "choice" && !Object.hasOwn(question.options, answer.label);
          if (
            !invalidChoice &&
            (question.type !== "score" ||
              (answer.type === "score" &&
                answer.score >= 0 &&
                answer.score <= question.levels.length - 1)) &&
            (answer.confidence === null || (answer.confidence >= 0 && answer.confidence <= 1))
          )
            primary = answer;
        }
        usage = {
          kind: "usage",
          inputTokens: raw.usage?.inputTokens ?? null,
          outputTokens: raw.usage?.outputTokens ?? null,
          reportedCostUsd: reportedCost(raw.providerMetadata),
        };
        return raw;
      },
    };
    let result: Awaited<ReturnType<typeof experimental_decide>>;
    try {
      result = await experimental_decide({
        model: observed,
        state: call.state,
        questions,
        maxRetries: 0,
        ...(call.maxOutputTokens === undefined ? {} : { maxOutputTokens: call.maxOutputTokens }),
        abortSignal: call.signal,
        ...safetyProviderOptions(route.provider, call.safetyIdentifier),
      });
    } catch (error) {
      if (call.signal.aborted) throw error;
      if (oversized) throw new ProviderFailure("input_too_large", null, false, NOTHING_BILLED);
      const failure =
        error instanceof Experimental_DecisionRefusalError
          ? new ProviderFailure("refused", null, false, usage)
          : classify(error, usage);
      throw new DecisionResponseFailure(failure, responseModel, primary, invalidChoice);
    }
    const billed: ProviderBilling = {
      kind: "usage",
      inputTokens: result.usage.inputTokens ?? null,
      outputTokens: result.usage.outputTokens ?? null,
      reportedCostUsd: reportedCost(result.providerMetadata),
    };
    let answer: DecisionAnswer;
    let answers: Record<string, DecisionAnswer> | undefined;
    try {
      const raw = result.answers as unknown as Record<string, Record<string, unknown>>;
      answer = toAnswer(raw.q as Record<string, unknown>);
      if (call.questions !== undefined)
        answers = Object.fromEntries(
          Object.keys(call.questions).map((name) => [
            name,
            toAnswer(raw[name] as Record<string, unknown>),
          ]),
        );
    } catch {
      throw new DecisionResponseFailure(
        new ProviderFailure("unavailable", null, false, billed),
        responseModel,
        primary,
      );
    }
    return {
      answer,
      ...(answers === undefined ? {} : { answers }),
      inputTokens: billed.inputTokens,
      outputTokens: billed.outputTokens,
      reportedCostUsd: billed.reportedCostUsd,
      responseModel,
    };
  }
}

/**
 * The principal's safety identifier in each vendor's own field. Vercel AI Gateway passes the
 * provider keys through to the provider it routes to.
 */
function safetyProviderOptions(provider: ProviderKind, id: string | undefined) {
  if (id === undefined) return {};
  const anthropic = { metadata: { userId: id } };
  return {
    providerOptions:
      provider === "anthropic"
        ? { anthropic }
        : { gateway: { user: id }, openai: { safetyIdentifier: id }, anthropic },
  };
}

/** The safety identifier as Vercel AI Gateway's own end-user field, for its embedding and audio routes. */
function gatewayUser(id: string | undefined) {
  return id === undefined ? {} : { gateway: { user: id } };
}

/** One question in the SDK's shape: choices and score levels become its `criteria`. */
function sdkQuestion(question: DecisionQuestion) {
  const instructions =
    question.instructions === undefined ? {} : { instructions: question.instructions };
  return question.type === "choice"
    ? { type: "choice" as const, ...instructions, criteria: { ...question.options } }
    : question.type === "score"
      ? { type: "score" as const, ...instructions, criteria: [...question.levels] }
      : { type: "boolean" as const, instructions: question.instructions };
}

function toAnswer(answer: Record<string, unknown>): DecisionAnswer {
  const probabilities = answer.probabilities as Record<string, number> | undefined;
  if (answer.type === "choice") {
    const label = String(answer.choice);
    return { type: "choice", label, confidence: probabilities?.[label] ?? null };
  }
  if (answer.type === "score") {
    const score = Number(answer.score);
    return {
      type: "score",
      label: String(score),
      score,
      confidence: probabilities?.[String(score)] ?? null,
    };
  }
  const probability = Number(answer.probability);
  const label = probability >= 0.5 ? "true" : "false";
  return { type: "boolean", label, confidence: label === "true" ? probability : 1 - probability };
}

/** `observed`: the usage of a provider result that arrived before the failure, if one did. */
function classify(error: unknown, observed?: ProviderBilling): ProviderFailure {
  const status =
    typeof error === "object" && error !== null && "statusCode" in error
      ? Number((error as { statusCode: unknown }).statusCode)
      : Number.NaN;
  if (!Number.isInteger(status)) return new ProviderFailure("unavailable", null, true, observed);
  const billing = observed ?? httpFailureBilling(status);
  if (status === 429) return new ProviderFailure("rate_limited", status, true, billing);
  if (isRequestRejection(status))
    return new ProviderFailure("request_rejected", status, false, billing);
  return new ProviderFailure("unavailable", status, status === 408 || status >= 500, billing);
}

function reportedCost(metadata: unknown): number | null {
  const cost = (metadata as { gateway?: { cost?: unknown } } | undefined)?.gateway?.cost;
  const value = typeof cost === "string" || typeof cost === "number" ? Number(cost) : Number.NaN;
  return Number.isFinite(value) ? value : null;
}

/** Pinned Scribe route through the same gateway credential as decision models. */
export class AiSdkTranscriptionAdapter implements TranscriptionPort {
  constructor(
    private readonly credentials: CredentialResolver,
    private readonly fetch?: typeof globalThis.fetch,
  ) {}

  async transcribe(
    request: Parameters<TranscriptionPort["transcribe"]>[0],
  ): Promise<AudioTranscription> {
    const apiKey = this.credentials("VERCEL_AI_GATEWAY_API_KEY");
    if (hasLocalSpend() || !apiKey) throw new Error("transcription_unavailable");
    const provider = createGateway({ apiKey, ...(this.fetch ? { fetch: this.fetch } : {}) });
    const result = await transcribe({
      model: provider.transcription("elevenlabs/scribe-v2"),
      audio: request.audio,
      // Gateway 4.0.160 does not forward the shared timestampGranularities option.
      providerOptions: {
        elevenlabs: { timestampsGranularity: "word", diarize: false, tagAudioEvents: false },
        ...gatewayUser(request.safetyIdentifier),
      },
      maxRetries: 0,
      // Bound provider waits independently of the Workflow's existing retries.
      abortSignal: AbortSignal.timeout(240_000),
    }).catch(() => {
      // SDK errors can include the encoded audio or provider body; Workflow history keeps a code.
      throw new Error("transcription_unavailable");
    });
    if (result.words === undefined || (result.text.trim() && result.words.length === 0))
      throw new Error("transcription_unavailable");
    return {
      model: "elevenlabs/scribe-v2",
      version: "ai-7.0.187/gateway-4.0.160",
      words: (result.words ?? [])
        .filter((word) => word.text.trim().length > 0)
        .map((word) => ({
          text: word.text,
          startMs: Math.floor(word.startSecond * 1000),
          endMs: Math.ceil(word.endSecond * 1000),
        })),
    };
  }
}

/** Embeddings share the decision gateway credential; callers own cancellation and retries. */
export class AiSdkEmbeddingAdapter implements EmbeddingPort {
  readonly route = EMBEDDING_ROUTE;
  constructor(
    private readonly credentials: CredentialResolver,
    private readonly fetch?: typeof globalThis.fetch,
  ) {}

  async embed(request: Parameters<EmbeddingPort["embed"]>[0]): Promise<EmbeddingResult> {
    request.signal.throwIfAborted();
    const apiKey = this.credentials("VERCEL_AI_GATEWAY_API_KEY");
    if (hasLocalSpend() || !apiKey) throw new Error("vector_unavailable");
    try {
      const provider = createGateway({ apiKey, ...(this.fetch ? { fetch: this.fetch } : {}) });
      const result = await embed({
        model: provider.embeddingModel(EMBEDDING_ROUTE.model),
        value: request.text,
        dimensions: EMBEDDING_ROUTE.dimension,
        ...(request.safetyIdentifier === undefined
          ? {}
          : { providerOptions: gatewayUser(request.safetyIdentifier) }),
        maxRetries: 0,
        abortSignal: request.signal,
      });
      return {
        ...EMBEDDING_ROUTE,
        vector: normalizeEmbedding(result.embedding),
        inputTokens: Number.isFinite(result.usage.tokens) ? result.usage.tokens : null,
      };
    } catch {
      request.signal.throwIfAborted();
      // Provider exceptions may contain source text or credentials.
      throw new Error("vector_unavailable");
    }
  }
}
