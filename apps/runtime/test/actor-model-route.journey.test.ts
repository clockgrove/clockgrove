// test-tier: 0
// test-seconds: 0
// test-claim: The live gateway route answers the hosted actor's request with a parsed command
//   proposal and accepts every runtime structured-output schema; a player's own words are asked as
//   one closed choice whichever gateway serves, for no more than is reserved; an actor's proposed
//   trade or delivery offer, to a resident or a visitor, becomes the very command the world checks

import { CAPABILITY_REGISTRY } from "@clockgrove/application";
import type { ConversationSession } from "@clockgrove/contracts";
import { TRADE_PAYLOAD_SCHEMAS } from "@clockgrove/domain";
import type { ModelCallRecord, ModelGateway } from "@clockgrove/model-gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTOR_ALIAS,
  actorGateway,
  actorPreparedResponder,
  actorWorldCommand,
  RUBRIC_PILOT_MODEL,
  rubricPilotGateway,
} from "../src/actor-model.js";
import type { QualificationOwner } from "../src/qualification.js";
import { qualifyDemo } from "../src/qualification-demo.js";
import { refereeModel } from "../src/visitor-referee.js";
import { wakeTriageDecider, wakeTriagePolicy } from "../src/wake-triage.js";
import { STRUCTURED_OUTPUTS } from "./structured-outputs.js";

// Opt-in: the hosted actor's own request through the real gateway route. `pnpm test` never sets
// CLOCKGROVE_MODEL_LIVE (and Turbo strips provider keys); model-live.yml's live-check sets both.
const key = process.env.VERCEL_AI_GATEWAY_API_KEY;
const live = process.env.CLOCKGROVE_MODEL_LIVE === "1" && Boolean(key);

afterEach(() => {
  vi.restoreAllMocks();
});

// A refused request keeps only its status in the record; print the provider's reason, which is
// provider text about the request's shape, never this test's prompt.
function printRefusals() {
  const send = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    const response = await send(...args);
    if (!response.ok)
      console.log(`provider refused: HTTP ${response.status} ${await response.clone().text()}`);
    return response;
  });
}

const attribution = {
  tenantId: "tenant-live-check",
  worldId: "world-live-check",
  principalId: "principal-live-check",
  actorId: null,
  audience: { kind: "world" as const, id: "world-live-check" },
};

it("makes a command of the trade an actor proposes to a resident or a visitor", () => {
  const granted = CAPABILITY_REGISTRY.grantsFor(["runtime:world-command"], {
    commands: ["trade.offer"],
    callsPerTurn: 1,
  });
  const amount = { objectId: "larder", kind: "food", quantity: 2 };
  const offer = { type: "trade.offer", tradeId: "swap", actorId: "ann" };
  const propose = (input: object) =>
    granted.authorize({ capability: "world.command", input } as never);
  for (const terms of [
    { toPersonaId: "ada", give: amount, want: { objectId: "whistle" } },
    { toActorId: "peer", give: { objectId: "whistle" }, want: amount, receiveObjectId: "jar" },
  ]) {
    const { type, ...fields } = { ...offer, ...terms };
    expect(propose({ type, ...fields })).toMatchObject({
      accepted: true,
      input: { type, ...fields },
    });
    const { command } = actorWorldCommand(
      { tenantId: "t", worldId: "w", timelineId: "l" } as never,
      "ann",
      "swap-command",
      { type, fields },
      "1",
      { epochs: {}, context: {}, issuedAt: 0 } as never,
    );
    expect(command.payload).toEqual({ schemaVersion: 1, ...fields });
    expect(TRADE_PAYLOAD_SCHEMAS["trade.offer"].safeParse(command.payload).success).toBe(true);
    for (const wrong of [{ quantity: 1 }, { give: "larder" }, { toActorId: "x", toPersonaId: "y" }])
      expect(propose({ type, ...fields, ...wrong })).toMatchObject({ accepted: false });
  }
});

describe("the world's model gateway", () => {
  it("sends an actor turn and a decision only to the chosen gateway, with only its key", async () => {
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      sent.push(`${url.origin} ${headers.get("authorization") ?? headers.get("x-api-key")}`);
      return new Response("{}", { status: 401 });
    });
    const turnAndDecision = async (MODEL_GATEWAY: string | undefined) => {
      const [openrouter, vercel, anthropic] = ["openrouter-key", "vercel-key", "anthropic-key"];
      const keys = {
        ...(MODEL_GATEWAY === undefined ? {} : { MODEL_GATEWAY }),
        OPENROUTER_API_KEY: openrouter,
        VERCEL_AI_GATEWAY_API_KEY: vercel,
        ANTHROPIC_API_KEY: anthropic,
        RUNTIME_SIGNING_SECRET: "gateway-choice-secret",
      };
      sent.length = 0;
      const turn = await actorGateway(keys)!.generateObject({
        alias: ACTOR_ALIAS,
        callId: "gateway-choice-turn",
        attribution,
        system: "Answer.",
        messages: [{ role: "user", text: "Hello." }],
        schema: Object.values(STRUCTURED_OUTPUTS)[0]!,
      });
      const policy = wakeTriagePolicy("{}")!;
      const fiber = {
        scope: { tenantId: attribution.tenantId, worldId: attribution.worldId },
        sessionId: "gateway-choice-session",
        runId: null,
        actorId: "gateway-choice-actor",
        principalId: attribution.principalId,
        personaId: "gateway-choice-persona",
      } as unknown as Parameters<typeof wakeTriageDecider>[2];
      const decider = wakeTriageDecider(keys, policy, fiber, (async () => undefined) as never)!;
      await decider
        .pick({
          alias: policy.modelAlias,
          callId: "gateway-choice-decision",
          state: "{}",
          options: { wake: "wake", rest: "rest" },
          instructions: "Choose.",
        } as Parameters<typeof decider.pick>[0])
        .catch(() => undefined);
      return { routes: turn.record.attempts.map((attempt) => attempt.routeId), sent: [...sent] };
    };
    expect(await turnAndDecision("openrouter")).toEqual({
      routes: ["openrouter/claude-opus-5.5"],
      sent: [
        "https://openrouter.ai Bearer openrouter-key",
        "https://openrouter.ai Bearer openrouter-key",
      ],
    });
    expect(await turnAndDecision(undefined)).toEqual({
      routes: ["vercel-ai-gateway/claude-opus-5.5", "anthropic/claude-opus-5-5"],
      sent: [
        "https://ai-gateway.vercel.sh Bearer vercel-key",
        "https://api.anthropic.com anthropic-key",
        "https://ai-gateway.vercel.sh Bearer vercel-key",
      ],
    });
  });
});

describe("a player's own words under the chosen gateway", () => {
  const pilot = RUBRIC_PILOT_MODEL.aliases.find(({ alias }) => alias === RUBRIC_PILOT_MODEL.alias)!;
  const direct = {
    id: "anthropic/claude-opus-5-5",
    provider: "anthropic",
    model: "claude-opus-5-5",
    credential: "ANTHROPIC_API_KEY",
    priceUsdPerMTok: { input: 5, output: 25 },
  };
  const keys = {
    RUNTIME_SIGNING_SECRET: "s",
    ANTHROPIC_API_KEY: "a",
    WORLD_MODEL_CONFIG: JSON.stringify({
      ...RUBRIC_PILOT_MODEL,
      aliases: [{ ...pilot, routes: [direct] }],
    }),
  };
  const asked = {
    action: "Off north.",
    callId: "words",
    attribution,
    state: "{}",
    questions: { q: { type: "choice" as const, options: { none: null, act_0: "go north" } } },
  };

  it("asks a direct Anthropic model the same closed choice, for at most the price it names", async () => {
    let sent: { url: string; body: string } | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      sent = { url: String(input), body: String(init?.body) };
      const events = [
        {
          type: "message_start",
          message: {
            id: "m",
            type: "message",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 50, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: '{"q":"act_0"}' },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 9 },
        },
        { type: "message_stop" },
      ];
      return new Response(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const call = refereeModel(keys)!.words!.plan(asked)!;
    if ("code" in call) throw new Error(call.code);
    const answer = await call.send();
    expect(answer).toMatchObject({
      status: "completed",
      labels: { q: "act_0" },
      record: { alias: RUBRIC_PILOT_MODEL.alias, callId: "words" },
    });
    expect(sent!.url).toMatch(/^https:\/\/api\.anthropic\.com\//u);
    expect(sent!.body).toContain("go north");
    expect(answer.record.costMicrousd).toBeGreaterThan(0);
    expect(call.ceilingMicrousd).toBeGreaterThan(answer.record.costMicrousd!);
  });

  it("bounds a decision's request and answer by what it reserves, and asks OpenRouter, which bounds none, through its model", async () => {
    let body: { maxOutputTokens?: number } | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      body = JSON.parse(String(init?.body));
      return new Response("{}", { status: 401 });
    });
    const vercel = refereeModel({ VERCEL_AI_GATEWAY_API_KEY: "v" })!;
    const call = vercel.words!.plan(asked)!;
    if ("code" in call) throw new Error(call.code);
    await call.send();
    // A microdollar for each token of the answer, and a tenth for each byte of the request.
    expect(call.ceilingMicrousd).toBeGreaterThanOrEqual(
      body!.maxOutputTokens! + JSON.stringify(body).length / 10,
    );
    const openrouter = refereeModel({ MODEL_GATEWAY: "openrouter", OPENROUTER_API_KEY: "o" })!;
    expect(openrouter.words!.alias).toBe(openrouter.alias.alias);
  });
});

describe("the qualification demo under the chosen gateway", () => {
  it("never calls Vercel from a world naming openrouter, though the demo's Vercel key is bound", async () => {
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      sent.push(new URL(input instanceof Request ? input.url : String(input)).origin);
      return new Response("{}", { status: 401 });
    });
    const owner = {
      scope: { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" },
      context: { principalId: "p" },
    } as unknown as QualificationOwner;
    const demo = (MODEL_GATEWAY?: string) =>
      qualifyDemo(
        owner,
        {
          ...(MODEL_GATEWAY === undefined ? {} : { MODEL_GATEWAY }),
          QUALIFICATION_DEMO_GATEWAY_KEY: "demo-vercel-key",
          RUNTIME_SIGNING_SECRET: "gateway-choice-secret",
        },
        (async () => {
          throw new Error("no database in this test");
        }) as never,
      );
    await expect(demo("openrouter")).rejects.toThrow("needs MODEL_GATEWAY vercel");
    await expect(demo("unknown")).rejects.toThrow("needs MODEL_GATEWAY vercel");
    expect(sent).toEqual([]);
    // Under Vercel, as today, the demo still reaches its gateway.
    await demo(undefined).catch(() => undefined);
    expect(sent).toContain("https://ai-gateway.vercel.sh");
  });
});

describe("an actor step under the chosen gateway", () => {
  const pilotAlias = RUBRIC_PILOT_MODEL.aliases.find(
    (alias) => alias.alias === RUBRIC_PILOT_MODEL.alias,
  )!;
  const direct = {
    id: "anthropic/claude-opus-5-5",
    provider: "anthropic" as const,
    model: "claude-opus-5-5",
    credential: "ANTHROPIC_API_KEY",
    priceUsdPerMTok: { input: 1, output: 1 },
  };
  const hosted = {
    id: "vercel-ai-gateway/claude-opus-5.5",
    provider: "vercel-ai-gateway" as const,
    model: "anthropic/claude-opus-5.5",
    credential: "VERCEL_AI_GATEWAY_API_KEY",
    priceUsdPerMTok: { input: 40, output: 200 },
  };
  const configured = (routes: (typeof direct | typeof hosted)[]) => ({
    ...RUBRIC_PILOT_MODEL,
    aliases: [{ ...pilotAlias, routes }],
  });
  const session = {
    sessionId: "gateway-choice-session",
    actorId: "beacon.pilot",
    participants: [
      { principalId: "principal-gateway-choice", personaId: "persona-gateway-choice" },
    ],
    scope: { tenantId: "tenant-gateway-choice", worldId: "world-gateway-choice" },
  } as unknown as ConversationSession;
  const reserve = async (
    configuration: ReturnType<typeof configured>,
    modelGateway: "vercel" | "openrouter",
  ) => {
    const prepare = actorPreparedResponder({
      configuration,
      modelGateway,
      gateway: {} as ModelGateway,
      grants: () =>
        CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe"], { commands: [], callsPerTurn: 1 }),
      perceive: async () => undefined,
    });
    return (await prepare(session, 1, "Hello.", "Hello.")).reserveMicrousd;
  };

  it("reserves for the route the gateway sends first", async () => {
    const both = configured([direct, hosted]);
    const throughVercel = await reserve(both, "vercel");
    const throughOpenRouter = await reserve(both, "openrouter");
    // Under OpenRouter the direct route is dropped, so the dearer hosted route is reserved for.
    expect(throughOpenRouter).toBe(await reserve(configured([hosted]), "vercel"));
    expect(throughOpenRouter).toBeGreaterThan(throughVercel);
  });

  it("refuses an alias left with no route before anything is reserved", () => {
    expect(() =>
      actorPreparedResponder({
        configuration: configured([direct]),
        modelGateway: "openrouter",
        gateway: {} as ModelGateway,
        grants: () => undefined,
        perceive: async () => undefined,
      }),
    ).toThrow("world model alias unavailable");
  });
});

describe.skipIf(!live)("actor model route (live)", () => {
  it("answers the hosted actor's structured request and parses its proposed command", async () => {
    printRefusals();
    // The composition the Worker builds for the pilot actor: its aliases, adapters and the
    // per-principal safety identifier keyed by a signing secret.
    const gateway = rubricPilotGateway(key as string, "live-check-signing-secret");
    const records: ModelCallRecord[] = [];
    const prepare = actorPreparedResponder({
      researchEnabled: true,
      configuration: RUBRIC_PILOT_MODEL,
      gateway,
      // The pilot's own actor-command policy, so the prompt asks for the command's JSON text.
      grants: () =>
        CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe", "runtime:world-command"], {
          commands: ["world.weather.set"],
          callsPerTurn: 1,
        }),
      perceive: async () => undefined,
      recordCall: async (_participant, _session, _runId, record) => void records.push(record),
    });
    const session = {
      sessionId: "live-check-session",
      actorId: "beacon.pilot",
      participants: [{ principalId: "principal-live-check", personaId: "persona-live-check" }],
      scope: { tenantId: "tenant-live-check", worldId: "world-live-check" },
    } as unknown as ConversationSession;
    const step = await prepare(session, 1, "Please make it rain.", "Please make it rain.", {
      runId: "run-live-check",
    });
    const answered = await step.send();
    expect(answered.outcomeCode, JSON.stringify(records.at(-1)?.attempts)).toBeUndefined();
    expect(answered.text.length).toBeGreaterThan(0);
    // The real model's input JSON text, parsed by the runtime into the proposal's input object.
    expect(answered.command).toMatchObject({
      capability: "world.command",
      input: { type: "world.weather.set", rainIntensity: expect.any(String) },
    });
    expect(records.at(-1)?.attempts.at(-1)).toMatchObject({
      routeId: "vercel-ai-gateway/claude-opus-5.5",
      outcome: "completed",
    });
  });

  it("accepts every structured-output schema the runtime sends", async () => {
    printRefusals();
    const gateway = rubricPilotGateway(key as string, "live-check-signing-secret");
    // Concurrently: the pilot alias's budget covers every reservation at once.
    const answered = Object.fromEntries(
      await Promise.all(
        Object.entries(STRUCTURED_OUTPUTS).map(async ([name, schema]) => {
          const outcome = await gateway.generateObject({
            alias: ACTOR_ALIAS,
            callId: `live-check-schema-${name}`,
            attribution,
            system: "Return one short example that fits the response format.",
            messages: [{ role: "user", text: "Example." }],
            schema,
          });
          // The provider took the schema and answered; whether a made-up example passes the
          // caller's own validation is not this check's claim.
          return [name, outcome.record.attempts.map((attempt) => attempt.outcome).join(",")];
        }),
      ),
    );
    expect(answered).toEqual(
      Object.fromEntries(
        Object.keys(STRUCTURED_OUTPUTS).map((name) => [
          name,
          expect.stringMatching(/^(completed|invalid_output)$/u),
        ]),
      ),
    );
  });
});

it("carries only declared delivery terms from an actor proposal", () => {
  const granted = CAPABILITY_REGISTRY.grantsFor(["runtime:world-command"], {
    commands: ["delivery.act"],
    callsPerTurn: 1,
  });
  const type = "delivery.act";
  const action = {
    kind: "delivery-offer",
    role: "debtor",
    other: { kind: "character", objectId: "peer" },
    promised: { kind: "water", quantity: 2 },
    deadline: "5000",
  };
  const fields = { actorId: "ann", action };
  const propose = (input: object) =>
    granted.authorize({ capability: "world.command", input } as never);
  expect(propose({ type, ...fields })).toMatchObject({
    accepted: true,
    input: { type, ...fields },
  });
  expect(propose({ type, ...fields, action: { ...action, acceptedBy: "peer" } })).toMatchObject({
    accepted: false,
  });
  const { command } = actorWorldCommand(
    { tenantId: "t", worldId: "w", timelineId: "l" } as never,
    "ann",
    "deal",
    { type, fields },
    "1",
    { epochs: {}, context: {}, issuedAt: 0 } as never,
  );
  expect(command.payload).toEqual({ schemaVersion: 1, ...fields });
});
