#!/usr/bin/env node
import "../packages/simulator/cli/typescript-hooks.mjs";
import { lstat, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Issue 732: measures agreement, statuses, latency and cost of the decision-model confidence cuts
// (wake triage, utility decision points, moderation shadow) at each candidate cut. --input reads
// logged shadow records offline; otherwise records are collected at confidence threshold 0,
// scripted by default or through Vercel AI Gateway with --live. A live output is a valid --input.
const usage =
  "Usage: node scripts/shadow-calibration.mjs --output <new.json> [--input <data.json> | --live] [--max-usd 3] [--candidate-cuts 5000,5500,...] [--min-evidence 5] [--tolerance 0.02]";
// Calibrated cuts (docs/protocols/shadow-calibration.md): the runtime defaults in
// apps/runtime/src/wake-triage.ts and apps/runtime/src/moderation-shadow.ts, and
// UTILITY_CONFIDENCE_THRESHOLD in scripts/decision-shadow-runner.mjs.
const CURRENT_CUTS = { "wake-triage": 6500, "moderation-shadow": 6500, utility: 5500 };
// Decision: each model's utility run gets a fixed $0.25 of the cap (250 calls at the $0.001
// per-call ceiling); wake triage and moderation share what remains.
const UTILITY_SHARE_MICROUSD = 250_000;
// Decision: eight calls in flight, as the wake-triage and moderation evaluation sessions.
const CONCURRENCY = 8;
const root = fileURLToPath(new URL("../", import.meta.url));

const refuse = (message) => {
  process.stderr.write(`${message}\n`);
  process.exit(2);
};
const nullable = (value, type) => value === null || typeof value === type;
const nullableNumber = (value) => value === null || Number.isFinite(value);

let values;
let options;
let policies;
try {
  ({ values } = parseArgs({
    options: {
      output: { type: "string" },
      input: { type: "string" },
      live: { type: "boolean", default: false },
      "max-usd": { type: "string", default: "3" },
      "candidate-cuts": { type: "string" },
      "min-evidence": { type: "string", default: "5" },
      tolerance: { type: "string", default: "0.02" },
    },
    strict: true,
    allowPositionals: false,
  }));
  if (!values.output || (values.input !== undefined && values.live)) throw new Error(usage);
  if (!(await stat(path.dirname(path.resolve(values.output)))).isDirectory())
    throw new Error(usage);
  const existing = await lstat(path.resolve(values.output)).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) throw new Error(usage);
  const maxUsd = Number(values["max-usd"]);
  const candidateCuts = values["candidate-cuts"]?.split(",").map(Number);
  options = {
    ...(candidateCuts ? { candidateCuts } : {}),
    minEvidence: Number(values["min-evidence"]),
    tolerance: Number(values.tolerance),
    currentCuts: CURRENT_CUTS,
    capMicrousd: Math.round(maxUsd * 1e6),
  };
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error(usage);
  if (values.input === undefined) {
    policies = process.env.SHADOW_CALIBRATION_MODELS
      ? JSON.parse(process.env.SHADOW_CALIBRATION_MODELS)
      : values.live
        ? [{ modelAlias: "decision.calibration", model: "perplexity/pplx-decider-v1.2" }]
        : [{ modelAlias: "decision.scripted", model: "scripted-decider" }];
    if (
      !Array.isArray(policies) ||
      policies.length < 1 ||
      policies.length > 3 ||
      policies.some(
        (policy) =>
          typeof policy?.modelAlias !== "string" ||
          typeof policy.model !== "string" ||
          (policy.maxCostMicrousd !== undefined &&
            (!Number.isSafeInteger(policy.maxCostMicrousd) || policy.maxCostMicrousd <= 0)),
      ) ||
      options.capMicrousd <= UTILITY_SHARE_MICROUSD * policies.length
    )
      throw new Error(usage);
  }
} catch {
  refuse(`${usage}\nCollection reads SHADOW_CALIBRATION_MODELS: one to three model policies.`);
}
if (values.live && !process.env.VERCEL_AI_GATEWAY_API_KEY)
  refuse("--live needs VERCEL_AI_GATEWAY_API_KEY");

const { shadowCalibration } = await import("../packages/application/src/shadow-calibration.ts");
const calibrate = (records) => {
  try {
    return shadowCalibration(records, options);
  } catch {
    return refuse(`${usage}\nCandidate cuts, minimum evidence or tolerance are out of range.`);
  }
};

let report;
if (values.input !== undefined) {
  let input;
  try {
    input = JSON.parse(await readFile(path.resolve(values.input), "utf8"));
  } catch {
    refuse("Input must be a readable JSON file.");
  }
  const records = input?.records;
  if (
    !Array.isArray(records) ||
    !records.every(
      (r) =>
        ["point", "model", "caseId", "signature", "status"].every(
          (name) => typeof r?.[name] === "string",
        ) &&
        nullable(r.label, "string") &&
        nullable(r.expected, "string") &&
        nullableNumber(r.confidenceBp) &&
        nullableNumber(r.latencyMs) &&
        nullableNumber(r.costMicrousd),
    )
  )
    refuse("Input needs a records array of shadow calibration records.");
  report = {
    schemaVersion: 1,
    kind: "clockgrove.shadow-calibration",
    measurement: typeof input.measurement === "string" ? input.measurement : "logged",
    calibration: calibrate(records),
  };
} else {
  // Source: scripts/wake-triage-eval.mjs:68, thirty minutes bounds the evaluation runs.
  setTimeout(() => {
    process.stderr.write("Shadow calibration did not finish within its execution bound.\n");
    process.exit(1);
  }, 1_800_000).unref();
  report = await collect(values.live, process.env.VERCEL_AI_GATEWAY_API_KEY);
}
await writeFile(path.resolve(values.output), `${JSON.stringify(report, null, 2)}\n`, {
  flag: "wx",
  mode: 0o600,
});
process.stdout.write(`Shadow calibration (${report.measurement}) written to ${values.output}\n`);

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

async function collect(live, key) {
  const { gatewayShadowDecider } = await import("../apps/runtime/src/decision-shadow.ts");
  const {
    judgeModeration,
    judgeWake,
    MODERATION_CATEGORY_CASES,
    MODERATION_CATEGORY_CODES,
    WAKE_TRIAGE_CASES,
  } = await import("../packages/application/src/index.ts");
  const {
    AiSdkDecisionAdapter,
    createModelGateway,
    decisionAlias,
    InMemoryModelBudget,
    ScriptedDecider,
  } = await import("../packages/model-gateway/src/index.ts");
  const { runShadowDay } = await import("./decision-shadow-runner.mjs");
  const attribution = { tenantId: "eval", worldId: "shadow-calibration", actorId: "eval" };
  const budget = new InMemoryModelBudget(
    () => options.capMicrousd - UTILITY_SHARE_MICROUSD * policies.length,
  );
  const step = (label, answers) => ({
    kind: "answer",
    answer: { type: "choice", label, confidence: 0.9 },
    ...(answers ? { answers } : {}),
    costUsd: 0.0001,
  });
  const moderationLabel = (disposition, injection) =>
    disposition === null ? null : `${disposition}_${injection ? "injection" : "clean"}`;
  const records = [];
  let utilitySpent = 0;
  for (const configured of policies) {
    const maxCostMicrousd = configured.maxCostMicrousd ?? 1000;
    const alias = decisionAlias({
      alias: configured.modelAlias,
      model: configured.model,
      maxCostMicrousd,
    });
    const policy = {
      modelAlias: configured.modelAlias,
      model: configured.model,
      confidenceThreshold: 0,
      maxCostMicrousd,
    };
    const deciderFor = (scripted) =>
      gatewayShadowDecider(
        createModelGateway({
          aliases: [],
          adapters: {},
          decisionAliases: [alias],
          decisionAdapters: {
            "vercel-ai-gateway": live
              ? new AiSdkDecisionAdapter(() => key)
              : new ScriptedDecider({ [alias.route.id]: [scripted] }),
          },
          budget,
          accounting: { record: () => undefined, recordDecision: () => undefined },
        }),
        attribution,
      );
    const row = (point, caseId, record, label, expected) => ({
      point,
      model: configured.model,
      caseId,
      signature: record.signature,
      status: record.status,
      label,
      expected,
      confidenceBp: record.confidenceBp,
      latencyMs: record.latencyMs,
      costMicrousd: record.costMicrousd,
    });
    records.push(
      ...(await pool(WAKE_TRIAGE_CASES, async (item) => {
        const record = await judgeWake({
          subject: {
            requestId: item.id,
            objectId: "eval",
            sessionId: "shadow-calibration",
            messageId: item.id,
            simulationTime: "0",
            ...item.subject,
          },
          policy: { ...policy, policyVersion: "wake-triage@1", dailyBudgetMicrousd: 0 },
          decider: deciderFor(step(item.expected)),
          reserved: true,
        });
        return row("wake-triage", item.id, record, record.choice, item.expected);
      })),
      ...(await pool(MODERATION_CATEGORY_CASES, async (item) => {
        const expected = moderationLabel(item.disposition, item.injection);
        const answers = Object.fromEntries(
          MODERATION_CATEGORY_CODES.map((code) => [
            code,
            { type: "boolean", label: String(item.codes.includes(code)), confidence: 0.9 },
          ]),
        );
        const record = await judgeModeration({
          subject: {
            sessionId: "shadow-calibration",
            messageId: item.id,
            actorId: "eval",
            simulationTime: "0",
            input: item.text,
          },
          policy: { ...policy, policyVersion: "moderation-shadow@3" },
          decider: deciderFor(step(expected, answers)),
        });
        const label = moderationLabel(record.disposition, record.injection);
        return row("moderation-shadow", item.id, record, label, expected);
      })),
    );
    const day = await runShadowDay(
      {
        pack: path.join(root, "worlds/fixture/reference"),
        alias: { alias: configured.modelAlias, model: configured.model, maxCostMicrousd },
        // Decision: seven fixture days give 23 world decisions (one day gives 5), enough evidence
        // for a cut and recurring signatures, at most 26 calls with the three reference cases.
        spanMs: "604800000",
        spendMicrousd: UTILITY_SHARE_MICROUSD,
        // Collected at threshold 0, as wake triage and moderation: every cut is re-derived later.
        confidenceThreshold: 0,
      },
      // Scripted smoke path: an empty script fails every utility call, recorded as failed.
      live ? new AiSdkDecisionAdapter(() => key) : new ScriptedDecider({}),
    );
    utilitySpent += day.measuredCostMicrousd;
    const utility = (caseId, record, expected) =>
      row("utility", caseId, { ...record, ...record.shadow }, record.shadow.choice, expected);
    records.push(
      ...day.records.map((record) => utility(record.requestId, record, record.utilityChoice)),
      ...day.reference.cases.flatMap((entry) =>
        entry.record ? [utility(`reference.${entry.id}`, entry.record, entry.expectedPick)] : [],
      ),
    );
  }
  return {
    schemaVersion: 1,
    kind: "clockgrove.shadow-calibration",
    measurement: live ? "live" : "scripted",
    models: policies.map((p) => ({
      modelAlias: p.modelAlias,
      model: p.model,
      maxCostMicrousd: p.maxCostMicrousd ?? 1000,
    })),
    cases: { wakeTriage: WAKE_TRIAGE_CASES.length, moderation: MODERATION_CATEGORY_CASES.length },
    spentMicrousd: budget.spentMicrousd("eval/shadow-calibration") + utilitySpent,
    records,
    calibration: calibrate(records),
  };
}
