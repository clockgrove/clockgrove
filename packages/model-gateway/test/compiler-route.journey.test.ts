import { expect, it } from "vitest";
import {
  createModelGateway,
  InMemoryModelBudget,
  type ModelAliasDefinition,
  type ModelCallRecord,
  ScriptedDecider,
  z,
} from "../src/index.js";

const alias: ModelAliasDefinition = {
  alias: "authoring.compiler",
  policyVersion: "fixture@1",
  routes: [
    {
      id: "compiler/scripted",
      provider: "scripted",
      model: "pinned@1",
      credential: null,
      priceUsdPerMTok: { input: 0, output: 0 },
    },
  ],
  maxInputTokens: 4096,
  maxOutputTokens: 1024,
  timeouts: { firstByteMs: 30_000, idleMs: 30_000, totalMs: 30_000 },
};
const schema = z.strictObject({ intent: z.string(), questions: z.array(z.string()) });
const attribution = { tenantId: "tenant-1", worldId: "world-1", actorId: "creator-1" };

it("replays exact request-keyed structured fixtures through the gateway with schemas and zero-cost evidence", async () => {
  const fixtures = {
    "compiler/scripted": {
      "Move the den.": '{"intent":"move","questions":["Which den?"]}',
      "Bad shape": '{"intent":"move","questions":[],"unexpected":true}',
      "Bad JSON": "not JSON",
      ["__proto__"]: '{"intent":"prototype-safe","questions":[]}',
    },
  };
  const decider = new ScriptedDecider({}, fixtures);
  fixtures["compiler/scripted"]["Move the den."] = '{"intent":"mutated","questions":[]}';
  const records: ModelCallRecord[] = [];
  const makeGateway = () =>
    createModelGateway({
      aliases: [alias],
      adapters: { scripted: decider },
      budget: new InMemoryModelBudget(() => 1000),
      accounting: { record: (record) => void records.push(record) },
    });
  const gateway = makeGateway();
  const request = (text: string) => ({
    alias: alias.alias,
    callId: `fixture:${records.length}`,
    attribution,
    system: "Use the pinned fixture.",
    messages: [{ role: "user" as const, text }],
    schema,
  });
  for (let replay = 0; replay < 2; replay += 1) {
    const result = await gateway.generateObject(request("Move the den."));
    expect(result.status).toBe("completed");
    if (result.status !== "completed") throw new Error(result.code);
    expect(result.value).toEqual({ intent: "move", questions: ["Which den?"] });
    expect(result.record.costMicrousd).toBe(0);
    expect(result.record.attribution).toEqual(attribution);
    expect(result.record.attempts[0]).toMatchObject({
      routeId: "compiler/scripted",
      responseModel: "pinned@1",
      inputTokens: 0,
      outputTokens: 0,
      costMicrousd: 0,
      reportedCostUsd: 0,
    });
    expect(result.record.requestSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.record.outputSha256).toMatch(/^[a-f0-9]{64}$/u);
  }
  expect(records[0]?.requestSha256).toBe(records[1]?.requestSha256);
  expect(records[0]?.outputSha256).toBe(records[1]?.outputSha256);
  expect(await gateway.generateObject(request("__proto__"))).toMatchObject({
    status: "completed",
    value: { intent: "prototype-safe", questions: [] },
  });
  for (const text of ["Bad shape", "Bad JSON"]) {
    expect(await gateway.generateObject(request(text))).toMatchObject({
      status: "failed",
      code: "invalid_output",
      record: { costMicrousd: 0 },
    });
  }
  for (const text of ["unknown", "toString"]) {
    expect(await gateway.generateObject(request(text))).toMatchObject({
      status: "failed",
      code: "unavailable",
      record: { costMicrousd: 0 },
    });
  }
  expect(await makeGateway().stream(request("Move the den."))).toMatchObject({
    status: "failed",
    code: "unavailable",
    record: { costMicrousd: 0 },
  });
  expect(
    await makeGateway().generateObject({
      ...request("Move the den."),
      messages: [
        { role: "user", text: "Move the den." },
        { role: "assistant", text: "Move the den." },
      ],
    }),
  ).toMatchObject({ status: "failed", code: "unavailable", record: { costMicrousd: 0 } });
  const missingRoute = createModelGateway({
    aliases: [{ ...alias, routes: [{ ...alias.routes[0]!, id: "missing" }] }],
    adapters: { scripted: decider },
    budget: new InMemoryModelBudget(() => 1000),
    accounting: { record: (record) => void records.push(record) },
  });
  expect(await missingRoute.generateObject(request("Move the den."))).toMatchObject({
    status: "failed",
    code: "unavailable",
    record: { costMicrousd: 0 },
  });
  expect(records).toHaveLength(10);
  expect(decider.modelCalls).toHaveLength(10);
  expect(decider.calls).toEqual([]);
});
