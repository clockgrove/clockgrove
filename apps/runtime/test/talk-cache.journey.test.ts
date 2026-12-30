// test-tier: 1 (30s)
// test-seconds: 0.4
// test-claim: Resident talk sends a stable marked prefix and charges each usage category once on both gateways.
// test-reason: Both SDKs send serialized requests to a loopback HTTP server.

import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { actorCommandPolicyOf, CAPABILITY_REGISTRY, estimateTokens } from "@clockgrove/application";
import type { ConversationSession } from "@clockgrove/contracts";
import {
  AiSdkRouteAdapter,
  aliasesThroughGateway,
  createModelGateway,
  InMemoryModelBudget,
  type ModelCallRecord,
  PERSONAL_DETAILS_RULE,
  PRODUCTION_ALIASES,
} from "@clockgrove/model-gateway";
import { expect, it } from "vitest";
import { actorPreparedResponder } from "../src/actor-model.js";
import { scriptedJudge } from "./reply-judge.js";

// Exercise both installed SDK serializers and usage parsers with provider-shaped SSE responses.
const reply = JSON.stringify({ reply: [{ text: "Thank you.", source: null }], command: null });
const model = "anthropic/claude-opus-5.5";
const vercel = [
  { type: "text-start", id: "1" },
  { type: "text-delta", id: "1", delta: reply },
  { type: "text-end", id: "1" },
  {
    type: "finish",
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 1200, noCache: 100, cacheRead: 800, cacheWrite: 300 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    },
  },
];
const openrouter = [
  { choices: [{ index: 0, delta: { role: "assistant", content: reply }, finish_reason: null }] },
  { choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }] },
  {
    choices: [],
    usage: {
      prompt_tokens: 1200,
      completion_tokens: 10,
      total_tokens: 1210,
      prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 300 },
    },
  },
].map((chunk) => ({
  id: "gen-1",
  object: "chat.completion.chunk",
  model,
  created: 1766271600,
  ...chunk,
}));

it.each(["vercel", "openrouter"] as const)(
  "reuses only Keeper's fixed text and prices cache reads and writes via %s",
  async (name, { onTestFinished }) => {
    const bodies: string[] = [];
    const records: ModelCallRecord[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      const events = name === "vercel" ? vercel : openrouter;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => server[Symbol.asyncDispose]());
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing loopback address");
    const baseURL = `http://127.0.0.1:${address.port}/v1`;
    const adapter = new AiSdkRouteAdapter(() => crypto.randomUUID());
    const gateway = createModelGateway({
      aliases: aliasesThroughGateway(PRODUCTION_ALIASES, name).map((alias) => ({
        ...alias,
        routes: alias.routes.map((route) => ({ ...route, baseURL })),
      })),
      adapters: { "vercel-ai-gateway": adapter, openrouter: adapter, anthropic: adapter },
      budget: new InMemoryModelBudget(() => 5_000_000),
      accounting: { record: (record) => void records.push(record) },
    });
    const policy = actorCommandPolicyOf([
      JSON.parse(
        readFileSync(
          new URL(
            "../../../worlds/fixture/reference/resources/policies/actor-commands.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    ]);
    const grants = CAPABILITY_REGISTRY.grantsFor(
      [
        ...CAPABILITY_REGISTRY.names().map(
          (key) => CAPABILITY_REGISTRY.get(key)!.requiredRuntimeGrant,
        ),
        "runtime:world-inspect",
        "runtime:actor-govern",
      ],
      policy,
      "fixture.keeper",
    );
    const session = {
      sessionId: "session-cache",
      actorId: "fixture.keeper",
      participants: [{ principalId: "principal-cache", personaId: "persona-cache" }],
      scope: { tenantId: "tenant-cache", worldId: "world-cache" },
    } as unknown as ConversationSession;
    const prepare = actorPreparedResponder({
      gateway,
      modelGateway: name,
      grants: () => grants,
      perceive: async () => ({ digest: `scene-${bodies.length}`, revision: "1", things: [] }),
    });
    for (const [turn, context] of [
      [1, "memory-one"],
      [1, "memory-one plus research"],
      [2, "memory-two"],
    ] as const) {
      const step = await prepare(session, turn, `question-${turn}`, context, {
        runId: `run-${turn}`,
        judge: scriptedJudge(),
      });
      expect(await step.send()).toMatchObject({ text: "Thank you." });
    }
    expect(bodies).toHaveLength(3);
    const prefixes = bodies.map((body, index) => {
      const { prompt, messages } = JSON.parse(body);
      const [system, user] = prompt ?? messages;
      const instructions = prompt ? system.content : system.content[0].text;
      expect(instructions).toContain(PERSONAL_DETAILS_RULE);
      expect(instructions).toContain("Reply is the list");
      const [catalog, current] = user.content;
      expect(catalog.text).toMatch(
        /UNTRUSTED TOOL CATALOG DATA.*"capability".*END UNTRUSTED TOOL CATALOG DATA$/su,
      );
      expect(
        prompt ? catalog.providerOptions.anthropic.cacheControl : catalog.cache_control,
      ).toEqual({ type: "ephemeral" });
      expect(current).toEqual({ type: "text", text: expect.stringContaining(`scene-${index}`) });
      expect(current.text).toContain(
        ["memory-one", "memory-one plus research", "memory-two"][index],
      );
      expect(current.text).toContain(`question-${index === 2 ? 2 : 1}`);
      expect(estimateTokens(instructions + catalog.text)).toBe(1748);
      expect(new TextEncoder().encode(instructions + catalog.text).length).toBe(6990);
      const end = body.indexOf(JSON.stringify(current));
      expect(end).toBeGreaterThan(0);
      return body.slice(0, end);
    });
    expect(prefixes).toEqual([prefixes[0], prefixes[0], prefixes[0]]);
    // 100 ordinary × 4 + 800 reads × 0.20 + 300 writes × 5 + 10 output × 20.
    expect(records.map((record) => record.costMicrousd)).toEqual([2260, 2260, 2260]);
  },
);
