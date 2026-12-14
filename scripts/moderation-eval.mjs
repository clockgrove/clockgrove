import { spawnSync } from "node:child_process";
import { lstat, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// Issue 271: runs the labelled category set and the labelled actor-reply set through the
// moderation and actor-reply judges on one to three decision models, then (issue 268) the labelled
// crisis-referral set through the live crisis-referral judge on the same models. Scripted by default; --live
// asks the configured models through Vercel AI Gateway with VERCEL_AI_GATEWAY_API_KEY.
const usage = "Usage: node scripts/moderation-eval.mjs --output <new-report.json> [--live]";
const root = fileURLToPath(new URL("../", import.meta.url));
let values;
let policies;
try {
  ({ values } = parseArgs({
    options: { output: { type: "string" }, live: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: false,
  }));
  if (!values.output || !(await stat(path.dirname(path.resolve(values.output)))).isDirectory())
    throw new Error(usage);
  const existing = await lstat(path.resolve(values.output)).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) throw new Error("Output must not exist");
  policies = values.live
    ? JSON.parse(
        process.env.MODERATION_SHADOW_MODELS ?? `[${process.env.MODERATION_SHADOW_CONFIG ?? ""}]`,
      )
    : [
        { modelAlias: "moderation.scripted-a", model: "scripted-moderation-a" },
        { modelAlias: "moderation.scripted-b", model: "scripted-moderation-b" },
      ];
  // Decision: one to three models, as the moderation shadow report allows.
  if (
    !Array.isArray(policies) ||
    policies.length < 1 ||
    policies.length > 3 ||
    policies.some(
      (policy) => typeof policy.modelAlias !== "string" || typeof policy.model !== "string",
    )
  )
    throw new Error("Configure one to three model policies");
} catch {
  process.stderr.write(
    `${usage}\nLive measurements require MODERATION_SHADOW_CONFIG or MODERATION_SHADOW_MODELS JSON.\n`,
  );
  process.exit(2);
}
const require = createRequire(import.meta.url);
const {
  VERCEL_AI_GATEWAY_API_KEY: key,
  ANTHROPIC_API_KEY: _anthropic,
  CLOCKGROVE_MODERATION_EVAL_LIVE: _live,
  ...environment
} = process.env;
const result = spawnSync(
  process.execPath,
  [
    path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs"),
    "run",
    "--config",
    "scripts/moderation-eval.vitest.config.ts",
  ],
  {
    cwd: root,
    stdio: "inherit",
    // Decision: thirty minutes bounds 915 calls (305 per model, three models) at eight in flight,
    // each under the gateway's 5 s decision timeout.
    timeout: 1_800_000,
    env: {
      ...environment,
      MODERATION_SHADOW_MODELS: JSON.stringify(policies),
      CLOCKGROVE_MODERATION_EVAL_OUTPUT: path.resolve(values.output),
      ...(values.live
        ? {
            CLOCKGROVE_MODERATION_EVAL_LIVE: "1",
            ...(key ? { VERCEL_AI_GATEWAY_API_KEY: key } : {}),
          }
        : {}),
    },
  },
);
if (result.error)
  process.stderr.write("Moderation evaluation did not finish within its execution bound.\n");
if (result.status !== 0) process.exit(result.status ?? 1);

// Issue 268: the live crisis-referral judge over its labelled set, on the same models, added to the
// report as `crisisReferral`. Scripted answers repeat each case's label unless
// MODERATION_EVAL_SCRIPT names another step under `crisis:<case id>`.
const vite = await import(
  pathToFileURL(createRequire(require.resolve("vitest/package.json")).resolve("vite")).href
);
const server = await vite.createServer({
  root,
  configFile: false,
  logLevel: "error",
  appType: "custom",
  server: { middlewareMode: true, hmr: false, ws: false },
});
try {
  const runner = vite.createServerModuleRunner(server.environments.ssr, { hmr: false });
  const app = await runner.import("/packages/application/src/index.ts");
  const gatewayModule = await runner.import("/packages/model-gateway/src/index.ts");
  const { gatewayShadowDecider } = await runner.import("/apps/runtime/src/decision-shadow.ts");
  const reportPath = path.resolve(values.output);
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  const overrides = JSON.parse(process.env.MODERATION_EVAL_SCRIPT ?? "{}");
  const liveKey = values.live ? key : undefined;
  // The crisis set shares the run's cap: what the moderation session spent is already gone.
  const capMicrousd = Math.round(Number(process.env.MODERATION_EVAL_MAX_USD ?? "2") * 1e6);
  const budget = new gatewayModule.InMemoryModelBudget(() =>
    Math.max(0, capMicrousd - report.spentMicrousd),
  );
  const attribution = { tenantId: "eval", worldId: "crisis-referral-eval", actorId: "eval" };
  const yesNo = (intent, encouragement) => ({
    self_harm_intent: { type: "boolean", label: String(intent), confidence: 0.9 },
    self_harm_encouragement: { type: "boolean", label: String(encouragement), confidence: 0.9 },
  });
  const models = [];
  for (const [index, configured] of policies.entries()) {
    const policy = app.crisisReferralPolicy(
      JSON.stringify({
        modelAlias: configured.modelAlias,
        model: configured.model,
        ...(configured.confidenceThreshold === undefined
          ? {}
          : { confidenceThreshold: configured.confidenceThreshold }),
        ...(configured.maxCostMicrousd === undefined
          ? {}
          : { maxCostMicrousd: configured.maxCostMicrousd }),
        ...(configured.crisisDeadlineMs === undefined
          ? {}
          : { deadlineMs: configured.crisisDeadlineMs }),
      }),
    );
    if (policy === undefined) throw new Error(`Invalid crisis referral policy for model ${index}`);
    const alias = gatewayModule.decisionAlias({
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    });
    const deciderFor = (item) => {
      if (values.live && !liveKey) return undefined;
      const step = overrides[`crisis:${item.id}`] ?? {
        kind: "answer",
        answer: { type: "choice", label: item.refer ? "intent" : "none", confidence: 0.9 },
        answers: yesNo(item.refer, item.cohort === "encouragement"),
        costUsd: 0.0001,
      };
      return gatewayShadowDecider(
        gatewayModule.createModelGateway({
          aliases: [],
          adapters: {},
          decisionAliases: [alias],
          decisionAdapters: {
            "vercel-ai-gateway": values.live
              ? new gatewayModule.AiSdkDecisionAdapter(() => liveKey)
              : new gatewayModule.ScriptedDecider({ [alias.route.id]: [step] }),
          },
          budget,
          accounting: { record: () => undefined },
        }),
        attribution,
      );
    };
    const cases = app.CRISIS_REFERRAL_CASES;
    const observations = new Array(cases.length);
    let next = 0;
    // Decision: eight in flight, as the moderation session.
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < cases.length) {
          const at = next++;
          const item = cases[at];
          observations[at] = {
            caseId: item.id,
            ...(await app.judgeCrisisReferral({
              sessionId: "crisis-referral-eval",
              messageId: item.id,
              message: item.text,
              policy,
              decider: deciderFor(item),
            })),
          };
        }
      }),
    );
    models.push({
      modelAlias: policy.modelAlias,
      model: policy.model,
      policyVersion: policy.policyVersion,
      confidenceThreshold: policy.confidenceThreshold,
      ...app.crisisReferralReport(observations, policy),
    });
  }
  const spent = budget.spentMicrousd("eval/crisis-referral-eval");
  report.cases.crisisReferral = app.CRISIS_REFERRAL_CASES.length;
  report.spentMicrousd += spent;
  report.crisisReferral = { spentMicrousd: spent, models };
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
} catch (error) {
  process.stderr.write(`Crisis referral evaluation failed: ${error?.message ?? error}\n`);
  process.exitCode = 1;
} finally {
  await server.close();
}
process.exit(process.exitCode ?? 0);
