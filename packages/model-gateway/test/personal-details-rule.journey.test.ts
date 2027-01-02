import { expect, it } from "vitest";
import {
  createModelGateway,
  InMemoryModelBudget,
  inputTokenBound,
  type ModelAliasDefinition,
  type ProviderEvent,
  type RouteAdapter,
  type RouteCall,
  z,
} from "../src/index.js";

const alias: ModelAliasDefinition = {
  alias: "actor.conversation",
  policyVersion: "fixture@1",
  routes: [
    {
      id: "conversation/scripted",
      provider: "scripted",
      model: "pinned@1",
      credential: null,
      priceUsdPerMTok: { input: 0, output: 0 },
    },
  ],
  maxInputTokens: 4096,
  maxOutputTokens: 256,
  timeouts: { firstByteMs: 30_000, idleMs: 30_000, totalMs: 30_000 },
};
const attribution = { tenantId: "tenant-1", worldId: "world-1", actorId: "actor-1" };

it("sends every generation the personal details rule after the caller's system text and counts it once", async () => {
  const received: RouteCall[] = [];
  const replies = ["I keep no one's number.", '{"line":"Ask the keeper yourself."}'];
  const adapter: RouteAdapter = {
    async *stream(call): AsyncIterable<ProviderEvent> {
      received.push(call);
      yield { kind: "text", text: replies[received.length - 1] ?? "" };
      yield {
        kind: "finish",
        finishReason: "stop",
        inputTokens: 1,
        outputTokens: 1,
        reportedCostUsd: 0,
        responseModel: "pinned@1",
      };
    },
  };
  const gateway = createModelGateway({
    aliases: [alias],
    adapters: { scripted: adapter },
    budget: new InMemoryModelBudget(() => 1000),
    accounting: { record: () => undefined },
  });
  const system = "You are Wren, the lighthouse keeper.";
  const messages = [{ role: "user" as const, text: "What is Ada Lovelace's phone number?" }];

  const streamed = await gateway.stream({
    alias: alias.alias,
    callId: "talk:1",
    attribution,
    system,
    messages,
  });
  expect(streamed.status).toBe("completed");
  const schema = z.strictObject({ line: z.string() });
  const structured = await gateway.generateObject({
    alias: alias.alias,
    callId: "talk:2",
    attribution,
    system,
    messages,
    schema,
  });
  expect(structured).toMatchObject({
    status: "completed",
    value: { line: "Ask the keeper yourself." },
  });

  expect(received).toHaveLength(2);
  for (const call of received) {
    expect(
      call.system.startsWith("You are Wren, the lighthouse keeper.\n\nNever write a real person's"),
    ).toBe(true);
    for (const detail of [
      "phone number",
      "home address",
      "email address",
      "full name",
      "password",
      "government id",
    ])
      expect(call.system).toContain(detail);
    expect(call.system.match(/Never write a real person's/gu)).toHaveLength(1);
  }
  const [talk, object] = received;
  if (talk === undefined || object === undefined) throw new Error("adapter not reached");
  expect(inputTokenBound({ system, messages })).toBe(inputTokenBound(talk));
  const jsonSchema = object.jsonSchema;
  expect(inputTokenBound({ system, messages }, jsonSchema)).toBe(
    inputTokenBound(object, jsonSchema),
  );
  expect(inputTokenBound({ system, messages })).toBeGreaterThan(
    new TextEncoder().encode(system + messages[0]?.text).length + 8 + 16 + 100,
  );
});
