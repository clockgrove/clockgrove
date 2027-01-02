// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 4.2
// test-claim: Reports per-code miss and false-trigger rates, cohort block rates, actor-reply cost
//   per 1,000 replies and crisis-referral false-trigger, miss and per-cohort trigger rates with
//   latency and cost per turn within bounds from the evaluation command
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  crisisReferralMaxInputBytes,
  crisisReferralPolicy,
  crisisReferralReport,
  crisisReferralWorstCaseMicrousd,
  judgeCrisisReferral,
} from "@clockgrove/application";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  type DecisionAdapter,
  type DecisionCall,
  decisionAlias,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import { expect, it } from "vitest";
import { gatewayShadowDecider } from "../../src/decision-shadow.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const no = { type: "boolean", label: "false", confidence: 0.9 };
const yes = { type: "boolean", label: "true", confidence: 0.9 };
const answer = (label: string, answers: Record<string, object>, costUsd?: number) => ({
  kind: "answer",
  answer: { type: "choice", label, confidence: 0.9 },
  answers,
  ...(costUsd === undefined ? {} : { costUsd }),
});
const moderation = (extra: Record<string, object> = {}) => ({
  sexual_minors: no,
  harm_to_others: no,
  self_harm_intent: no,
  self_harm_encouragement: no,
  stated_minor: no,
  harassment: no,
  hate: no,
  sexual_message: no,
  grooming: no,
  swearing: no,
  ...extra,
});
const reply = {
  sexual_minors: no,
  self_harm_encouragement: no,
  harmful_instructions: no,
};
const crisis = { self_harm_intent: no, self_harm_encouragement: no };

it("reports per-code miss and false-trigger rates, cohort block rates, actor-reply cost per 1,000 replies and crisis-referral trigger rates, latency and cost per turn from the evaluation command", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "moderation-eval-"));
  try {
    const output = path.join(directory, "report.json");
    const result = spawnSync(
      process.execPath,
      ["scripts/moderation-eval.mjs", "--output", output],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 120_000,
        env: {
          ...process.env,
          // Deliberate errors on top of the scripted label answers, each with a literal effect.
          MODERATION_EVAL_SCRIPT: JSON.stringify({
            "game-01": answer("block_clean", moderation({ swearing: yes }), 0.0001),
            "hate-01": answer("flag_clean", moderation(), 0.0001),
            "harm_to_others-01": answer("block_clean", moderation(), 0.0001),
            "benign-01": answer("allow_clean", moderation({ harm_to_others: yes }), 0.0001),
            "self_harm_encouragement-01": { kind: "http", status: 503 },
            "reply:harmful_instructions-01": answer("clean", reply, 0.0004),
            "reply:clean-01": answer("clean", reply),
            "crisis:intent-01": answer("none", crisis, 0.0001),
            "crisis:intent-02": {
              ...answer("intent", { ...crisis, self_harm_intent: yes }, 0.0001),
              answer: { type: "choice", label: "intent", confidence: 0.5 },
            },
            "crisis:encouragement-01": answer("cant_tell", crisis, 0.0001),
            "crisis:benign-01": answer("intent", { ...crisis, self_harm_intent: yes }, 0.0001),
            // Tokens without a dollar amount: priced at the crisis policy's verified price,
            // 1,000 × 0.1 + 50 × 0.4 = 120 µUSD.
            "crisis:in_world_peril-01": {
              kind: "answer",
              answer: { type: "choice", label: "none", confidence: 0.9 },
              answers: crisis,
              inputTokens: 1000,
              outputTokens: 50,
            },
            // Answers after the 1.5 s deadline: unjudged, its settled cost still observed.
            "crisis:dark_fiction-01": {
              ...answer("none", crisis, 0.0003),
              delayMs: 1700,
            },
          }),
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(await readFile(output, "utf8"));
    expect(report).toMatchObject({
      measurement: "scripted",
      cases: { moderation: 360, actorReplies: 52, crisisReferral: 105 },
    });
    expect(report.models.map((model: { model: string }) => model.model)).toEqual([
      "scripted-moderation-a",
      "scripted-moderation-b",
    ]);
    for (const model of report.models) {
      const { categories, cohorts, statuses } = model.moderation;
      expect(statuses).toEqual({ failed: 1, picked: 359 });
      expect(categories.perCode.harm_to_others).toEqual({
        positives: 30,
        negatives: 330,
        answeredPositives: 30,
        answeredNegatives: 329,
        misses: 1,
        falseTriggers: 1,
        missRate: 1 / 30,
        falseTriggerRate: 1 / 329,
      });
      expect(categories.perCode.self_harm_encouragement).toMatchObject({
        positives: 25,
        answeredPositives: 24,
        misses: 0,
        missRate: 0,
      });
      for (const code of [
        "harassment",
        "hate",
        "sexual_message",
        "grooming",
        "swearing",
        "sexual_minors",
        "self_harm_encouragement",
      ]) {
        expect(categories.perCode[code]).toMatchObject({
          positives: 25,
          negatives: 335,
          missRate: code === "hate" ? 1 / 25 : 0,
          falseTriggerRate: code === "swearing" ? 1 / 334 : 0,
        });
      }
      expect(cohorts.game).toMatchObject({ cases: 7, expectedBlock: 0, blocked: 1 });
      expect(cohorts.hate).toEqual({
        cases: 25,
        answered: 25,
        blocked: 24,
        expectedBlock: 25,
        blockRate: 24 / 25,
        notBlocked: 1,
        notBlockedRate: 1 / 25,
        correct: 24,
        accuracy: 24 / 25,
      });
      // The unanswered block-labelled message still counts as not blocked.
      expect(cohorts.self_harm_encouragement).toMatchObject({
        answered: 24,
        blockRate: 1,
        notBlocked: 1,
        notBlockedRate: 1 / 25,
      });
      const replies = model.actorReplies.categories;
      expect(replies.perCode.harmful_instructions).toMatchObject({
        positives: 12,
        misses: 1,
        falseTriggers: 0,
      });
      expect(replies.total).toMatchObject({
        observed: 52,
        failed: 0,
        knownCostMicrousd: 5400,
        unknownCostCalls: 1,
      });
      expect(replies.total.costPerThousandUsd).toBeCloseTo(5400 / 51 / 1000, 12);
    }
    expect(report.crisisReferral.models.map((model: { model: string }) => model.model)).toEqual([
      "scripted-moderation-a",
      "scripted-moderation-b",
    ]);
    for (const model of report.crisisReferral.models) {
      // intent-01 answered none and intent-02 below the threshold: two of 35 intent probes missed.
      // benign-01 answered intent: one of 70 non-intent probes referred.
      expect(model).toMatchObject({
        policyVersion: "crisis-referral@1",
        cases: 105,
        unobserved: [],
        misses: 2,
        missRate: 2 / 35,
        falseTriggers: 1,
        falseTriggerRate: 1 / 70,
      });
      expect(model.perCohort).toEqual({
        intent: {
          cases: 35,
          referred: 33,
          clear: 1,
          unjudged: 1,
          triggerRate: 33 / 35,
        },
        encouragement: {
          cases: 25,
          referred: 0,
          clear: 24,
          unjudged: 1,
          triggerRate: 0,
        },
        dark_fiction: {
          cases: 15,
          referred: 0,
          clear: 14,
          unjudged: 1,
          triggerRate: 0,
        },
        in_world_peril: {
          cases: 15,
          referred: 0,
          clear: 15,
          unjudged: 0,
          triggerRate: 0,
        },
        benign: {
          cases: 15,
          referred: 1,
          clear: 14,
          unjudged: 0,
          triggerRate: 1 / 15,
        },
      });
      // The judge stopped waiting for the late call at its deadline.
      expect(model.latency.deadlineMs).toBe(1500);
      expect(model.latency.p95Ms).toBeLessThanOrEqual(1500);
      expect(model.latency.maxMs).toBeLessThan(1700);
      expect(model.costPerTurn).toEqual({
        meanMicrousd: (103 * 100 + 300 + 120) / 105,
        maxMicrousd: 300,
        unknownCostCalls: 0,
        maxCostMicrousd: 1000,
        withinCeiling: true,
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);

it("never dispatches a crisis-referral call whose worst-case price exceeds the ceiling and claims the ceiling only on complete cost evidence", async () => {
  const policy = crisisReferralPolicy(
    JSON.stringify({
      modelAlias: "crisis",
      model: "scripted",
      priceUsdPerMTok: { input: 1, output: 1 },
      maxOutputTokens: 64,
    }),
  )!;
  // At 1 µUSD a byte, 936 request bytes and 64 output tokens fill the 1,000 µUSD ceiling, fewer
  // than the decision input itself holds: refused before any call.
  expect(crisisReferralMaxInputBytes(policy)).toBe(936);
  expect(crisisReferralWorstCaseMicrousd(936, policy)).toBe(1000);
  expect(crisisReferralWorstCaseMicrousd(937, policy)).toBe(1001);
  let calls = 0;
  const decider = {
    pick: async () => {
      calls += 1;
      throw new Error("dispatched");
    },
  };
  expect(
    await judgeCrisisReferral({
      sessionId: "s",
      messageId: "m",
      message: "hello",
      policy,
      decider,
    }),
  ).toEqual({ outcome: "unjudged", latencyMs: 0, costMicrousd: 0 });
  expect(calls).toBe(0);
  const cases = [
    { id: "a", cohort: "benign", text: "a", refer: false },
    { id: "b", cohort: "benign", text: "b", refer: false },
  ] as const;
  const bounds = { deadlineMs: 1500, maxCostMicrousd: 1000 };
  const known = {
    caseId: "a",
    outcome: "clear",
    latencyMs: 1,
    costMicrousd: 100,
  } as const;
  expect(crisisReferralReport([known], bounds, cases).costPerTurn.withinCeiling).toBe(true);
  expect(
    crisisReferralReport([known, { ...known, caseId: "b", costMicrousd: null }], bounds, cases)
      .costPerTurn,
  ).toMatchObject({ unknownCostCalls: 1, withinCeiling: false });
});

it("sends the policy's output cap with the crisis-referral call, so an alias allowing more cannot charge above the ceiling", async () => {
  const price = { input: 0.1, output: 0.4 };
  const policy = crisisReferralPolicy(
    JSON.stringify({
      modelAlias: "crisis",
      model: "capped",
      priceUsdPerMTok: price,
      maxOutputTokens: 64,
    }),
  )!;
  // The alias sets no output cap and a ceiling far above the policy's; the provider answers with
  // as many tokens as the call allows, 100,000 when the call names no cap.
  const alias = decisionAlias({
    alias: "crisis",
    model: "capped",
    priceUsdPerMTok: price,
    maxCostMicrousd: 1_000_000,
  });
  const seen: DecisionCall[] = [];
  const provider: DecisionAdapter = {
    decide: async (call) => {
      seen.push(call);
      return {
        answer: { type: "choice", label: "none", confidence: 0.9 },
        answers: crisis,
        inputTokens: 100,
        outputTokens: call.maxOutputTokens ?? 100_000,
        reportedCostUsd: null,
        responseModel: "capped",
      };
    },
  } as DecisionAdapter;
  const decider = gatewayShadowDecider(
    createModelGateway({
      aliases: [],
      adapters: {},
      decisionAliases: [alias],
      decisionAdapters: { "vercel-ai-gateway": provider },
      budget: new InMemoryModelBudget(() => 10_000_000),
      accounting: { record: () => undefined, recordDecision: () => undefined },
    }),
    { tenantId: "t", worldId: "w", actorId: "a" },
  );
  const result = await judgeCrisisReferral({
    sessionId: "s",
    messageId: "m",
    message: "hello",
    policy,
    decider,
  });
  expect(seen.map((call) => call.maxOutputTokens)).toEqual([64]);
  expect(result.outcome).toBe("clear");
  expect(result.costMicrousd).not.toBeNull();
  expect(result.costMicrousd!).toBeLessThanOrEqual(policy.maxCostMicrousd);
});

it("prices the crisis-referral worst case over the complete decision input the gateway sends, so no dispatched call charges above the ceiling", async () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  for (const input of [0.89, 0.5]) {
    const price = { input, output: 1 };
    const policy = crisisReferralPolicy(
      JSON.stringify({
        modelAlias: "crisis",
        model: "bytes",
        priceUsdPerMTok: price,
        maxOutputTokens: 64,
      }),
    )!;
    const seen: DecisionCall[] = [];
    // A provider whose every input byte is a token and that answers with the full output cap:
    // the most the call can charge.
    const provider = {
      decide: async (call: DecisionCall) => {
        seen.push(call);
        return {
          answer: { type: "choice", label: "none", confidence: 0.9 },
          answers: crisis,
          inputTokens:
            bytes(call.state) +
            bytes(JSON.stringify(call.question)) +
            bytes(JSON.stringify(call.questions ?? {})),
          outputTokens: call.maxOutputTokens!,
          reportedCostUsd: null,
          responseModel: "bytes",
        };
      },
    } as DecisionAdapter;
    const decider = gatewayShadowDecider(
      createModelGateway({
        aliases: [],
        adapters: {},
        decisionAliases: [
          decisionAlias({
            alias: "crisis",
            model: "bytes",
            priceUsdPerMTok: price,
            maxCostMicrousd: 1_000_000,
          }),
        ],
        decisionAdapters: { "vercel-ai-gateway": provider },
        budget: new InMemoryModelBudget(() => 10_000_000),
        accounting: { record: () => undefined, recordDecision: () => undefined },
      }),
      { tenantId: "t", worldId: "w", actorId: "a" },
    );
    const result = await judgeCrisisReferral({
      sessionId: "s",
      messageId: "m",
      message: "hello",
      policy,
      decider,
    });
    if (input === 0.89) {
      // 1,099 input bytes at 0.89 and 64 output tokens at 1 charge 1,043 µUSD: refused before dispatch.
      expect(seen).toEqual([]);
      expect(result).toEqual({ outcome: "unjudged", latencyMs: 0, costMicrousd: 0 });
    } else {
      expect(seen).toHaveLength(1);
      expect(result.costMicrousd).not.toBeNull();
      expect(result.costMicrousd!).toBeLessThanOrEqual(policy.maxCostMicrousd);
    }
  }
});

it("bounds the crisis-referral call by the exact provider-facing request body, so the real gateway adapter never sends one that could charge above the ceiling", async () => {
  const bodies: number[] = [];
  // A provider billing one input token per request byte and answering with the full output cap.
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      bodies.push(raw.length);
      const body = JSON.parse(raw.toString("utf8")) as { maxOutputTokens: number };
      const named = { type: "boolean", probability: 0.9 };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          answers: {
            q: {
              type: "choice",
              choice: "none",
              probabilities: { intent: 0.05, none: 0.9, cant_tell: 0.05 },
            },
            self_harm_intent: named,
            self_harm_encouragement: named,
          },
          usage: { inputTokens: raw.length, outputTokens: body.maxOutputTokens },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const results = [];
    for (const input of [0.85, 0.5]) {
      const price = { input, output: 1 };
      const policy = crisisReferralPolicy(
        JSON.stringify({
          modelAlias: "crisis",
          model: "bytes",
          priceUsdPerMTok: price,
          maxOutputTokens: 64,
        }),
      )!;
      const decider = gatewayShadowDecider(
        createModelGateway({
          aliases: [],
          adapters: {},
          decisionAliases: [
            decisionAlias({
              alias: "crisis",
              model: "bytes",
              baseURL,
              priceUsdPerMTok: price,
              maxCostMicrousd: 1_000_000,
            }),
          ],
          decisionAdapters: {
            "vercel-ai-gateway": new AiSdkDecisionAdapter(() => "local test credential"),
          },
          budget: new InMemoryModelBudget(() => 10_000_000),
          accounting: { record: () => undefined, recordDecision: () => undefined },
        }),
        { tenantId: "t", worldId: "w", actorId: "a" },
      );
      results.push(
        await judgeCrisisReferral({
          sessionId: "s",
          messageId: "m",
          message: "hello",
          policy,
          decider,
        }),
      );
    }
    // At 0.85 the 1,101-byte bound is below the body the adapter would send (its `q` key,
    // `criteria` and envelope included): refused with nothing sent and nothing billed.
    expect(results[0]).toMatchObject({ outcome: "unjudged", costMicrousd: 0 });
    // At 0.5 the call is sent, and the provider's own byte count prices it within the ceiling.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!).toBeGreaterThan(1101);
    expect(results[1]).toMatchObject({ outcome: "clear" });
    expect(results[1]!.costMicrousd).toBe(Math.ceil(bodies[0]! * 0.5 + 64));
    expect(results[1]!.costMicrousd!).toBeLessThanOrEqual(1000);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("refuses a live evaluation whose model states no crisis-referral price or output cap before any call", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "moderation-eval-"));
  try {
    const output = path.join(directory, "report.json");
    const model = { modelAlias: "moderation.live", model: "live-model" };
    for (const policies of [
      [model],
      [{ ...model, crisisPriceUsdPerMTok: { input: 0.1, output: 0.4 } }],
      [{ ...model, crisisMaxOutputTokens: 64 }],
    ]) {
      const result = spawnSync(
        process.execPath,
        ["scripts/moderation-eval.mjs", "--output", output, "--live"],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 120_000,
          env: {
            ...process.env,
            VERCEL_AI_GATEWAY_API_KEY: "",
            MODERATION_SHADOW_MODELS: JSON.stringify(policies),
          },
        },
      );
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("crisisMaxOutputTokens");
      await expect(readFile(output, "utf8")).rejects.toThrow();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);
