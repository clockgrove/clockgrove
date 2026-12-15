import { spawnSync } from "node:child_process";
import { lstat, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

// Issue 271: runs the labelled category set and the labelled actor-reply set through the
// moderation and actor-reply judges, and (issue 268) the labelled crisis-referral set through the
// live crisis-referral judge, on one to three decision models; a policy may set crisisDeadlineMs,
// and a live run states each model's crisisPriceUsdPerMTok and crisisMaxOutputTokens.
// Scripted by default; --live
// asks the configured models through Vercel AI Gateway with VERCEL_AI_GATEWAY_API_KEY.
const usage =
  "Usage: node scripts/moderation-eval.mjs --output <new-report.json> [--live]";
const root = fileURLToPath(new URL("../", import.meta.url));
let values;
let policies;
try {
  ({ values } = parseArgs({
    options: {
      output: { type: "string" },
      live: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  }));
  if (
    !values.output ||
    !(await stat(path.dirname(path.resolve(values.output)))).isDirectory()
  )
    throw new Error(usage);
  const existing = await lstat(path.resolve(values.output)).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) throw new Error("Output must not exist");
  policies = values.live
    ? JSON.parse(
        process.env.MODERATION_SHADOW_MODELS ??
          `[${process.env.MODERATION_SHADOW_CONFIG ?? ""}]`,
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
      (policy) =>
        typeof policy.modelAlias !== "string" ||
        typeof policy.model !== "string",
    )
  )
    throw new Error("Configure one to three model policies");
  // A live run prices each crisis-referral call before dispatch, so every model states its verified
  // price and output cap; one missing is refused here, before any model is called.
  const price = (value) =>
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 2 &&
    [value.input, value.output].every(
      (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
    );
  if (
    values.live &&
    policies.some(
      (policy) =>
        !price(policy.crisisPriceUsdPerMTok) ||
        !Number.isInteger(policy.crisisMaxOutputTokens) ||
        policy.crisisMaxOutputTokens < 1 ||
        policy.crisisMaxOutputTokens > 1_000_000 ||
        (policy.crisisDeadlineMs !== undefined &&
          (!Number.isInteger(policy.crisisDeadlineMs) ||
            policy.crisisDeadlineMs < 1 ||
            policy.crisisDeadlineMs > 5000)),
    )
  )
    throw new Error(
      "Configure each model's crisis-referral price and output cap",
    );
} catch {
  process.stderr.write(
    `${usage}\nLive measurements require MODERATION_SHADOW_CONFIG or MODERATION_SHADOW_MODELS JSON,\nwith each model's crisisPriceUsdPerMTok ({"input","output"} USD per million tokens) and\ncrisisMaxOutputTokens.\n`,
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
    path.join(
      path.dirname(require.resolve("vitest/package.json")),
      "vitest.mjs",
    ),
    "run",
    "--config",
    "scripts/moderation-eval.vitest.config.ts",
  ],
  {
    cwd: root,
    stdio: "inherit",
    // Decision: thirty minutes bounds 1,230 calls (410 per model, three models) at eight in flight,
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
  process.stderr.write(
    "Moderation evaluation did not finish within its execution bound.\n",
  );
process.exit(result.status ?? 1);
