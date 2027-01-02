import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AiSdkDecisionAdapter,
  AiSdkRouteAdapter,
  AiSdkTranscriptionAdapter,
  aliasesThroughGateway,
  createModelGateway,
  type DecisionCallRecord,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
  type ModelAccountingContext,
  type ModelAliasDefinition,
  type ModelCallRecord,
  PRODUCTION_ALIASES,
  ScriptedDecider,
  z,
} from "../src/index.js";

// Recorded OpenRouter answers in its published wire shapes: a chat-completions SSE stream whose
// last chunk carries `usage.cost`, and a Decisions API response.
// The key is synthetic and built at run time, so no key-shaped literal is committed.
const KEY = `fixture-${crypto.randomUUID()}`;
const MODEL = "anthropic/claude-opus-5.5";
const ROUTE = "openrouter/claude-opus-5.5";
const sse = (chunks: readonly object[]) =>
  `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
const chatStream = (deltas: readonly string[]) =>
  sse([
    ...deltas.map((content, index) => ({
      id: "gen-1766271600-recorded",
      provider: "Anthropic",
      model: MODEL,
      object: "chat.completion.chunk",
      created: 1766271600,
      choices: [
        {
          index: 0,
          delta: index === 0 ? { role: "assistant", content } : { content },
          finish_reason: null,
        },
      ],
    })),
    {
      id: "gen-1766271600-recorded",
      provider: "Anthropic",
      model: MODEL,
      object: "chat.completion.chunk",
      created: 1766271600,
      choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }],
    },
    {
      id: "gen-1766271600-recorded",
      provider: "Anthropic",
      model: MODEL,
      object: "chat.completion.chunk",
      created: 1766271600,
      choices: [],
      usage: {
        prompt_tokens: 25,
        completion_tokens: 9,
        total_tokens: 34,
        cost: 0.00028,
        prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    },
  ]);
const RECORDED_CHAT = chatStream(["It hangs by ", "the north gate."]);
const RECORDED_JSON = chatStream(['{"reply":"It hangs by ', 'the north gate."}']);
const RECORDED_DECISION = {
  id: "dec-1766271600-recorded",
  model: "openai/gpt-5-nano",
  provider: "OpenAI",
  answers: {
    q: {
      type: "choice",
      choice: "lit",
      probabilities: { lit: 0.86, dark: 0.14 },
      confidence: 0.86,
    },
  },
  usage: { input_tokens: 143, output_tokens: 2, cost: 0.0000187 },
};

type Sent = { url: URL; authorization: string | null; body: string };
let sent: Sent[] = [];
let replies: Response[] = [];
const recordedFetch: typeof globalThis.fetch = async (input, init) => {
  // The AI SDK provider passes a URL and init; OpenRouter's own SDK passes one Request.
  const url = new URL(input instanceof Request ? input.url : String(input));
  const body =
    input instanceof Request
      ? await input.clone().text()
      : typeof init?.body === "string"
        ? init.body
        : "";
  const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
  sent.push({ url, authorization: headers.get("authorization"), body });
  const reply = replies.shift();
  if (reply === undefined) throw new Error(`no recorded answer for ${url}`);
  return reply;
};
const sse200 = (body: string) =>
  new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
const json200 = (body: object) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const realFetch = globalThis.fetch;
beforeEach(() => {
  sent = [];
  replies = [];
  globalThis.fetch = async (input) => {
    expect.fail(`network call attempted: ${String(input)}`);
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const request of sent) {
    expect(request.url.host).toBe("openrouter.ai");
    expect(request.authorization).toBe(`Bearer ${KEY}`);
    expect(request.body).not.toContain(KEY);
  }
});

const credentials = (reference: string) => (reference === "OPENROUTER_API_KEY" ? KEY : undefined);
const conversation = aliasesThroughGateway(PRODUCTION_ALIASES, "openrouter").find(
  (alias) => alias.alias === "actor.conversation",
) as ModelAliasDefinition;
const triage = decisionAlias({
  provider: "openrouter",
  alias: "triage.wake",
  model: "openai/gpt-5-nano",
});
const attribution = { tenantId: "tenant-1", worldId: "world-1", actorId: "wren" };
const SCOPE = "tenant-1/world-1";
// Bound 23 (system) + 233 (personal details rule) + 21 + 8 (message) + 16 = 301 tokens:
// 301 × $4 + 1024 × $20 per MTok.
const RESERVATION = 21_684;
const request = {
  alias: "actor.conversation",
  callId: "call-1",
  attribution,
  system: "Answer in one sentence.",
  messages: [{ role: "user" as const, text: "Where is the lantern?" }],
};

function gateway(limitMicrousd: number, adapters = {}, cappedChat = false) {
  const budget = new InMemoryModelBudget(() => limitMicrousd);
  const records: ModelCallRecord[] = [];
  const decisions: { record: DecisionCallRecord; context?: ModelAccountingContext }[] = [];
  const instance = createModelGateway({
    aliases: [conversation],
    adapters: { openrouter: new AiSdkRouteAdapter(credentials, recordedFetch), ...adapters },
    decisionAliases: [triage],
    decisionAdapters: {
      openrouter: new AiSdkDecisionAdapter(credentials, recordedFetch, { cappedChat }),
    },
    budget,
    accounting: {
      record: (record) => void records.push(record),
      recordDecision: (record, context) =>
        void decisions.push({ record, ...(context === undefined ? {} : { context }) }),
    },
  });
  return { instance, budget, records, decisions };
}

describe("model calls through the OpenRouter gateway, replayed from recorded answers", () => {
  it("caps spend, records the call and reports OpenRouter's cost for a streamed reply", async () => {
    expect(conversation.routes).toEqual([
      expect.objectContaining({ id: ROUTE, provider: "openrouter", model: MODEL }),
    ]);
    const capped = gateway(RESERVATION - 1);
    replies.push(sse200(RECORDED_CHAT));
    expect(await capped.instance.stream(request)).toMatchObject({
      status: "failed",
      code: "budget_exceeded",
      record: { decision: "budget_refused", attempts: [], costMicrousd: 0 },
    });
    expect(sent).toEqual([]);
    expect(capped.budget.spentMicrousd(SCOPE)).toBe(0);
    replies = [];

    const open = gateway(1_000_000);
    replies.push(sse200(RECORDED_CHAT));
    const outcome = await open.instance.stream(request);
    expect(outcome).toMatchObject({ status: "completed", value: "It hangs by the north gate." });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url.href).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(open.records).toEqual([outcome.record]);
    expect(outcome.record).toMatchObject({
      alias: "actor.conversation",
      decision: "primary",
      reservedMicrousd: RESERVATION,
      // 25 × $4 + 9 × $20 per MTok, the same $0.00028 OpenRouter reported.
      costMicrousd: 280,
      outputSha256: "0552dd8ae50d9b457088683b2e287a03d640f745721243cdd1297e493b3dba41",
      attempts: [
        {
          routeId: ROUTE,
          provider: "openrouter",
          model: MODEL,
          responseModel: MODEL,
          outcome: "completed",
          inputTokens: 25,
          outputTokens: 9,
          costMicrousd: 280,
          reportedCostUsd: 0.00028,
          finishReason: "stop",
        },
      ],
    });
    expect(open.budget.spentMicrousd(SCOPE)).toBe(280);
    expect(1_000_000 - open.budget.spentMicrousd(SCOPE)).toBe(999_720);
  });

  it("caps spend, records the decision and reports its OpenRouter cost", async () => {
    const decision = {
      alias: "triage.wake",
      callId: "decide-1",
      attribution,
      state: "The lantern at the north gate is burning.",
      question: {
        type: "choice" as const,
        options: { lit: "The lantern is burning.", dark: "The lantern is out." },
      },
    };
    const capped = gateway(999);
    replies.push(json200(RECORDED_DECISION));
    expect(await capped.instance.decide(decision)).toMatchObject({
      status: "failed",
      code: "budget_exceeded",
      record: { providerCalled: false, costMicrousd: 0, reservedMicrousd: 0 },
    });
    expect(sent).toEqual([]);
    expect(capped.budget.spentMicrousd(SCOPE)).toBe(0);
    replies = [];

    const open = gateway(1_000);
    replies.push(json200(RECORDED_DECISION));
    const outcome = await open.instance.decide(decision);
    expect(outcome).toMatchObject({
      status: "completed",
      value: { type: "choice", label: "lit", confidence: 0.86 },
    });
    expect(sent.map((request) => request.url.href)).toEqual([
      "https://openrouter.ai/api/alpha/decisions",
    ]);
    expect(open.decisions).toEqual([
      {
        record: outcome.record,
        context: expect.objectContaining({
          routeId: "openrouter/openai/gpt-5-nano",
          provider: "openrouter",
        }),
      },
    ]);
    expect(outcome.record).toMatchObject({
      alias: "triage.wake",
      model: "openai/gpt-5-nano",
      responseModel: "openai/gpt-5-nano",
      outcome: "completed",
      label: "lit",
      providerCalled: true,
      inputTokens: 143,
      outputTokens: 2,
      reservedMicrousd: 1_000,
      // OpenRouter's $0.0000187, rounded to whole microdollars.
      costMicrousd: 19,
    });
    expect(open.budget.spentMicrousd(SCOPE)).toBe(19);
    expect(1_000 - open.budget.spentMicrousd(SCOPE)).toBe(981);
  });

  it("bounds an opted-in crisis choice with OpenRouter chat", async () => {
    const decide = (maxInputBytes: number) =>
      gateway(1000, {}, true).instance.decide({
        alias: "triage.wake",
        callId: "crisis",
        attribution,
        state: "The lantern is burning.",
        question: { type: "choice", options: { lit: "Burning", dark: "Out" } },
        questions: { burning: { type: "boolean", instructions: "Is it lit?" } },
        maxInputBytes,
        maxOutputTokens: 64,
      });
    expect(await decide(10)).toMatchObject({ status: "failed", code: "input_too_large" });
    expect(sent).toEqual([]);
    replies.push(
      json200({
        id: "chat-1",
        model: "openai/gpt-5-nano",
        created: 1,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: JSON.stringify({
                label: "lit",
                confidence: 0.9,
                probabilities: { burning: 0.8 },
              }),
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.00002 },
      }),
    );
    expect(await decide(8192)).toMatchObject({
      status: "completed",
      value: { label: "lit", confidence: 0.9 },
      answers: { burning: { label: "true", confidence: 0.8 } },
    });
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ max_tokens: 64 });
  });

  it("refuses a decision with an output cap before any request, since OpenRouter cannot enforce it", async () => {
    const open = gateway(1_000);
    replies.push(json200(RECORDED_DECISION));
    const outcome = await open.instance.decide({
      alias: "triage.wake",
      callId: "decide-capped",
      attribution,
      state: "The lantern at the north gate is burning.",
      question: {
        type: "choice" as const,
        options: { lit: "The lantern is burning.", dark: "The lantern is out." },
      },
      maxOutputTokens: 1,
    });
    expect(outcome).toMatchObject({
      status: "failed",
      code: "request_rejected",
      record: { providerCalled: false, costMicrousd: 0 },
    });
    expect(sent).toEqual([]);
    expect(open.budget.spentMicrousd(SCOPE)).toBe(0);
    replies = [];
  });

  it("sends the OpenRouter key only to OpenRouter and keeps routes already on it", async () => {
    const old = {
      ...conversation,
      routes: [
        {
          id: "vercel-ai-gateway/anthropic/claude-opus-5.5",
          provider: "vercel-ai-gateway" as const,
          model: MODEL,
          credential: "VERCEL_AI_GATEWAY_API_KEY",
          baseURL: "https://old-route.invalid/v1",
          priceUsdPerMTok: { input: 4, output: 20 },
        },
        {
          id: ROUTE,
          provider: "openrouter" as const,
          model: MODEL,
          credential: "OPENROUTER_API_KEY",
          priceUsdPerMTok: { input: 4, output: 20 },
        },
      ],
    };
    const [moved] = aliasesThroughGateway([old], "openrouter");
    expect(moved?.routes).toEqual([
      {
        id: "openrouter/anthropic/claude-opus-5.5",
        provider: "openrouter",
        model: MODEL,
        credential: "OPENROUTER_API_KEY",
        priceUsdPerMTok: { input: 4, output: 20 },
      },
      old.routes[1],
    ]);
    expect(decisionAliasThroughGateway(triage, "openrouter")).toEqual(triage);

    const adapter = new AiSdkRouteAdapter(credentials, recordedFetch);
    replies.push(sse200(RECORDED_CHAT));
    const controller = new AbortController();
    for await (const _ of adapter.stream({
      route: moved?.routes[0] as ModelAliasDefinition["routes"][number],
      system: "Answer in one sentence.",
      messages: [{ role: "user", text: "Where is the lantern?" }],
      maxOutputTokens: 64,
      signal: controller.signal,
    } as Parameters<AiSdkRouteAdapter["stream"]>[0])) {
      // Drain the recorded stream.
    }
    expect(sent.map((request) => request.url.href)).toEqual([
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
  });

  it("transcribes audio with word timestamps through OpenRouter's SDK", async () => {
    replies.push(
      json200({
        text: "Lantern lit.",
        language: "en",
        words: [
          { word: "Lantern", start: 0.12, end: 0.58, type: "word" },
          { word: "(wind)", start: 0.6, end: 0.9, type: "audio_event" },
          { word: "lit.", start: 0.91, end: 1.204, type: "word" },
        ],
        usage: { seconds: 2, cost: 0.0001 },
      }),
    );
    const transcriber = new AiSdkTranscriptionAdapter(credentials, recordedFetch, "openrouter");
    const result = await transcriber.transcribe({
      audio: new Uint8Array([79, 103, 103, 83]),
      mediaType: "audio/ogg",
      safetyIdentifier: "principal-7",
    });
    expect(result).toEqual({
      model: "elevenlabs/scribe-v2",
      version: "openrouter-sdk-1.5.262",
      words: [
        { text: "Lantern", startMs: 120, endMs: 580 },
        { text: "lit.", startMs: 910, endMs: 1204 },
      ],
    });
    expect(sent.map((request) => request.url.href)).toEqual([
      "https://openrouter.ai/api/v1/audio/transcriptions",
    ]);
    expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
      model: "elevenlabs/scribe-v2",
      input_audio: { data: "T2dnUw==", format: "ogg" },
      response_format: "verbose_json",
      timestamp_granularities: ["word"],
      diarize: false,
      user: "principal-7",
    });

    replies.push(new Response("{}", { status: 503 }));
    await expect(
      transcriber.transcribe({ audio: new Uint8Array([1]), mediaType: "audio/mp4" }),
    ).rejects.toThrow("transcription_unavailable");
  });

  it("replays a recorded OpenRouter answer offline with the same request and output digests", async () => {
    const schema = z.strictObject({ reply: z.string() });
    const structured = { ...request, callId: "call-2", schema };
    const live = gateway(1_000_000);
    replies.push(sse200(RECORDED_JSON));
    const recorded = await live.instance.generateObject(structured);
    expect(recorded).toMatchObject({
      status: "completed",
      value: { reply: "It hangs by the north gate." },
      record: {
        outputSha256: "c35a0c96fca0578fd6ae95c384232571402ecfe4684bc2c6239ca1d7fc990063",
        attempts: [{ provider: "openrouter", reportedCostUsd: 0.00028, costMicrousd: 280 }],
      },
    });
    expect(sent).toHaveLength(1);
    sent = [];

    const replayRoute = "replay/actor.conversation";
    const decider = new ScriptedDecider(
      {},
      { [replayRoute]: { "Where is the lantern?": '{"reply":"It hangs by the north gate."}' } },
    );
    const records: ModelCallRecord[] = [];
    const replay = createModelGateway({
      aliases: [
        {
          ...conversation,
          routes: [
            {
              id: replayRoute,
              provider: "scripted",
              model: MODEL,
              credential: null,
              priceUsdPerMTok: { input: 0, output: 0 },
            },
          ],
        },
      ],
      adapters: { scripted: decider },
      budget: new InMemoryModelBudget(() => 0),
      accounting: { record: (record) => void records.push(record) },
    });
    const replayed = await replay.generateObject(structured);
    expect(replayed).toMatchObject({
      status: "completed",
      value: { reply: "It hangs by the north gate." },
      record: {
        requestSha256: recorded.record.requestSha256,
        outputSha256: "c35a0c96fca0578fd6ae95c384232571402ecfe4684bc2c6239ca1d7fc990063",
        costMicrousd: 0,
      },
    });
    expect(records).toEqual([replayed.record]);
    expect(decider.modelCalls).toHaveLength(1);
    expect(sent).toEqual([]);
  });
});

describe("routes the OpenRouter gateway never serves", () => {
  it("drops an endpoint override from a route already on OpenRouter, so its key reaches only OpenRouter", async () => {
    const overridden = {
      ...conversation,
      routes: [
        {
          id: ROUTE,
          provider: "openrouter" as const,
          model: MODEL,
          credential: "OPENROUTER_API_KEY",
          baseURL: "https://fixture.invalid/v1",
          priceUsdPerMTok: { input: 4, output: 20 },
        },
      ],
    };
    const [served] = aliasesThroughGateway([overridden], "openrouter");
    expect(served?.routes).toEqual([
      {
        id: ROUTE,
        provider: "openrouter",
        model: MODEL,
        credential: "OPENROUTER_API_KEY",
        priceUsdPerMTok: { input: 4, output: 20 },
      },
    ]);
    const instance = createModelGateway({
      aliases: aliasesThroughGateway([overridden], "openrouter"),
      adapters: { openrouter: new AiSdkRouteAdapter(credentials, recordedFetch) },
      budget: new InMemoryModelBudget(() => 1_000_000),
      accounting: { record: () => undefined },
    });
    replies.push(sse200(RECORDED_CHAT));
    expect(await instance.stream(request)).toMatchObject({ status: "completed" });
    // afterEach holds every request to openrouter.ai with the key.
    expect(sent.map(({ url }) => url.href)).toEqual([
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
  });

  it("refuses an alias with no OpenRouter route before reserving any budget", async () => {
    const anthropicOnly = {
      ...conversation,
      alias: "actor.direct",
      routes: [
        {
          id: "anthropic/claude-opus-5-5",
          provider: "anthropic" as const,
          model: "claude-opus-5-5",
          credential: "ANTHROPIC_API_KEY",
          priceUsdPerMTok: { input: 4, output: 20 },
        },
      ],
    };
    expect(aliasesThroughGateway([anthropicOnly, conversation], "openrouter")).toEqual([
      conversation,
    ]);
    const budget = new InMemoryModelBudget(() => 1);
    const instance = createModelGateway({
      aliases: [{ ...anthropicOnly, routes: [] }, conversation],
      adapters: { openrouter: new AiSdkRouteAdapter(credentials, recordedFetch) },
      budget,
      accounting: { record: () => undefined },
    });
    await expect(instance.stream({ ...request, alias: "actor.direct" })).rejects.toThrow(
      "model alias actor.direct has no route",
    );
    expect(budget.spentMicrousd(SCOPE)).toBe(0);
    // The budget still refuses a call over its one microdollar.
    expect(await instance.stream(request)).toMatchObject({ code: "budget_exceeded" });
    expect(sent).toEqual([]);
  });
});
