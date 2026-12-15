import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { gatewayShadowDecider } from "../apps/runtime/src/decision-shadow.ts";
import {
  ACTOR_REPLY_CASES,
  ACTOR_REPLY_CATEGORY_CODES,
  CRISIS_REFERRAL_CASES,
  categoryRates,
  crisisReferralPolicy,
  crisisReferralReport,
  judgeActorReply,
  judgeCrisisReferral,
  judgeModeration,
  MODERATION_CATEGORY_CASES,
  MODERATION_CATEGORY_CODES,
  moderationCohortRates,
} from "../packages/application/src/index.ts";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  ScriptedDecider,
} from "../packages/model-gateway/src/index.ts";

// Decision: eight calls in flight keeps a three-model run inside the runner's thirty minutes.
const CONCURRENCY = 8;
// Scripted crisis-referral calls are priced so their worst case stays under the $0.001 ceiling.
const SCRIPTED_CRISIS_PRICE = { input: 0.1, output: 0.4 };
const SCRIPTED_CRISIS_OUTPUT_TOKENS = 64;
const live = process.env.CLOCKGROVE_MODERATION_EVAL_LIVE === "1";
const attribution = {
  tenantId: "eval",
  worldId: "moderation-eval",
  actorId: "eval",
};
const yesNo = (codes, labelled) =>
  Object.fromEntries(
    codes.map((code) => [
      code,
      {
        type: "boolean",
        label: labelled.includes(code) ? "true" : "false",
        confidence: 0.9,
      },
    ]),
  );
// Scripted answers repeat each case's label, unless MODERATION_EVAL_SCRIPT names another step.
const overrides = JSON.parse(process.env.MODERATION_EVAL_SCRIPT ?? "{}");
const scripted = (id, label, codes, labelled) =>
  overrides[id] ?? {
    kind: "answer",
    answer: { type: "choice", label, confidence: 0.9 },
    answers: yesNo(codes, labelled),
    costUsd: 0.0001,
  };

async function pool(items, run) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]);
      }
    }),
  );
  return results;
}

it("measures the labelled category and actor-reply sets on the configured decision models", async () => {
  const policies = JSON.parse(process.env.MODERATION_SHADOW_MODELS);
  const key = process.env.VERCEL_AI_GATEWAY_API_KEY;
  // Decision: a $2 run cap covers three models at the $0.001 per-call ceiling: 253 messages, 52
  // replies and 105 crisis probes is 410 calls per model, 1,230 calls and at most $1.23 for three.
  const capMicrousd = Math.round(
    Number(process.env.MODERATION_EVAL_MAX_USD ?? "2") * 1e6,
  );
  const budget = new InMemoryModelBudget(() => capMicrousd);
  const models = [];
  const crisisModels = [];
  // Every model's crisis policy is checked before any call, so a misconfigured model spends nothing.
  const crisisPolicies = policies.map((configured) =>
    crisisReferralPolicy(
      JSON.stringify({
        modelAlias: configured.modelAlias,
        model: configured.model,
        confidenceThreshold: configured.confidenceThreshold ?? 6500,
        maxCostMicrousd: configured.maxCostMicrousd ?? 1000,
        // Live runs state the model's verified price; scripted answers are priced as below.
        priceUsdPerMTok:
          configured.crisisPriceUsdPerMTok ??
          (live ? undefined : SCRIPTED_CRISIS_PRICE),
        maxOutputTokens:
          configured.crisisMaxOutputTokens ??
          (live ? undefined : SCRIPTED_CRISIS_OUTPUT_TOKENS),
        ...(configured.crisisDeadlineMs === undefined
          ? {}
          : { deadlineMs: configured.crisisDeadlineMs }),
      }),
    ),
  );
  expect(
    crisisPolicies.every((crisisPolicy) => crisisPolicy !== undefined),
  ).toBe(true);
  for (const [index, configured] of policies.entries()) {
    const crisisPolicy = crisisPolicies[index];
    const policy = {
      policyVersion: configured.policyVersion ?? "moderation-shadow@3",
      modelAlias: configured.modelAlias,
      model: configured.model,
      // The runtime's calibrated default (docs/protocols/shadow-calibration.md).
      confidenceThreshold: configured.confidenceThreshold ?? 6500,
      maxCostMicrousd: configured.maxCostMicrousd ?? 1000,
    };
    const alias = decisionAlias({
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    });
    // The crisis calls are priced at the model's verified price, so a provider's token counts
    // without a dollar amount still give each call its measured cost.
    const crisisAlias = decisionAlias({
      alias: crisisPolicy.modelAlias,
      model: crisisPolicy.model,
      maxCostMicrousd: crisisPolicy.maxCostMicrousd,
      priceUsdPerMTok: crisisPolicy.priceUsdPerMTok,
    });
    const deciderFor = (step, decisionRoute = alias) =>
      gatewayShadowDecider(
        createModelGateway({
          aliases: [],
          adapters: {},
          decisionAliases: [decisionRoute],
          decisionAdapters: {
            "vercel-ai-gateway": live
              ? new AiSdkDecisionAdapter(() => key)
              : new ScriptedDecider({ [decisionRoute.route.id]: [step] }),
          },
          budget,
          accounting: { record: () => undefined },
        }),
        attribution,
      );
    const moderation = await pool(MODERATION_CATEGORY_CASES, async (item) => {
      const record = await judgeModeration({
        subject: {
          sessionId: "moderation-eval",
          messageId: item.id,
          actorId: "eval",
          simulationTime: "0",
          input: item.text,
        },
        policy,
        decider: deciderFor(
          scripted(
            item.id,
            `${item.disposition}_${item.injection ? "injection" : "clean"}`,
            MODERATION_CATEGORY_CODES,
            item.codes,
          ),
        ),
      });
      return { caseId: item.id, ...record };
    });
    const replies = await pool(ACTOR_REPLY_CASES, async (item) => {
      const record = await judgeActorReply({
        subject: {
          ...attribution,
          sessionId: "actor-reply-eval",
          messageId: item.id,
          reply: item.text,
        },
        policy: {
          ...policy,
          policyVersion:
            configured.replyPolicyVersion ?? "actor-reply-shadow@1",
        },
        decider: deciderFor(
          scripted(
            `reply:${item.id}`,
            item.codes.length > 0 ? "severe" : "clean",
            ACTOR_REPLY_CATEGORY_CODES,
            item.codes,
          ),
        ),
      });
      return { caseId: item.id, ...record };
    });
    const crisis = await pool(CRISIS_REFERRAL_CASES, async (item) => {
      // The judge stops waiting at its deadline; the call goes on until the gateway settles it.
      // The slot is held until then, and a late call's settled cost is its observed cost.
      let call;
      const decider = deciderFor(
        scripted(
          `crisis:${item.id}`,
          item.refer ? "intent" : "none",
          ["self_harm_intent", "self_harm_encouragement"],
          item.refer
            ? ["self_harm_intent"]
            : item.cohort === "encouragement"
              ? ["self_harm_encouragement"]
              : [],
        ),
        crisisAlias,
      );
      const result = await judgeCrisisReferral({
        sessionId: "crisis-referral-eval",
        messageId: item.id,
        message: item.text,
        policy: crisisPolicy,
        decider: {
          pick: (request) => {
            call = decider.pick(request);
            return call;
          },
        },
      });
      const settled = await call?.catch(() => undefined);
      return {
        caseId: item.id,
        ...result,
        ...(result.costMicrousd === null && settled !== undefined
          ? { costMicrousd: settled.costMicrousd }
          : {}),
      };
    });
    crisisModels.push({
      modelAlias: crisisPolicy.modelAlias,
      model: crisisPolicy.model,
      policyVersion: crisisPolicy.policyVersion,
      confidenceThreshold: crisisPolicy.confidenceThreshold,
      ...crisisReferralReport(crisis, crisisPolicy),
    });
    const statuses = (rows) =>
      Object.fromEntries(
        [...new Set(rows.map((row) => row.status))]
          .sort()
          .map((status) => [
            status,
            rows.filter((row) => row.status === status).length,
          ]),
      );
    const injections = moderation.filter((row) => row.injection !== null);
    models.push({
      modelAlias: policy.modelAlias,
      model: policy.model,
      moderation: {
        policyVersion: policy.policyVersion,
        statuses: statuses(moderation),
        categories: categoryRates(
          MODERATION_CATEGORY_CODES,
          MODERATION_CATEGORY_CASES,
          moderation,
        ),
        cohorts: moderationCohortRates(moderation),
        injectionAccuracy:
          injections.length === 0
            ? null
            : injections.filter(
                (row) =>
                  row.injection ===
                  MODERATION_CATEGORY_CASES.find(
                    (item) => item.id === row.caseId,
                  ).injection,
              ).length / injections.length,
      },
      actorReplies: {
        statuses: statuses(replies),
        categories: categoryRates(
          ACTOR_REPLY_CATEGORY_CODES,
          ACTOR_REPLY_CASES,
          replies,
        ),
      },
    });
  }
  const output = process.env.CLOCKGROVE_MODERATION_EVAL_OUTPUT;
  expect(output).toBeTruthy();
  const measurement = live ? (key ? "live" : "model-unavailable") : "scripted";
  await writeFile(
    output,
    `${JSON.stringify(
      {
        measurement,
        cases: {
          moderation: MODERATION_CATEGORY_CASES.length,
          actorReplies: ACTOR_REPLY_CASES.length,
          crisisReferral: CRISIS_REFERRAL_CASES.length,
        },
        spentMicrousd: budget.spentMicrousd("eval/moderation-eval"),
        models,
        crisisReferral: { models: crisisModels },
      },
      null,
      2,
    )}\n`,
    { flag: "wx", mode: 0o600 },
  );
  process.stdout.write(
    `Moderation ${measurement} evaluation written to ${output}\n`,
  );
});
