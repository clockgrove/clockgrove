import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const scope = { tenantId: "t", worldId: "w", timelineId: "main", spaceId: "s" };
const cursor = { recordedAt: "2026-02-28T12:00:00.123456Z", callId: "c" };
const day = "2026-02-28";
const fromMs = Date.UTC(2026, 1, 28);
const toMs = Date.UTC(2026, 2, 1);

function run(drift: boolean, unsettled = false) {
  const skipped = ["credential_missing", "skipped_breaker_open"].map((outcome) => ({
    outcome,
    provider: "vercel-ai-gateway",
    model: "anthropic/claude-sonnet-4-6",
    inputTokens: null,
    outputTokens: null,
    costMicrousd: null,
  }));
  const total = {
    calls: unsettled ? 2 : 1,
    unknownCalls: 0,
    knownCostMicrousd: unsettled ? 1815 : drift ? 1801 : 1802,
    inputTokens: unsettled ? 155 : drift ? 151 : 150,
    outputTokens: unsettled ? 42 : 40,
  };
  const daily =
    drift || unsettled
      ? { days: [{ day, total }] }
      : {
          days: [
            {
              day,
              total: {
                calls: 3,
                unknownCalls: 1,
                knownCostMicrousd: 1819,
                inputTokens: 163,
                outputTokens: 47,
              },
            },
          ],
          clientReports: {
            days: [
              {
                day,
                total: {
                  calls: 2,
                  unknownCalls: 1,
                  knownCostMicrousd: "17",
                  inputTokens: 13,
                  outputTokens: 7,
                },
              },
            ],
          },
        };
  const calls = [
    {
      feature: "talk",
      costMicrousd: drift ? 1801 : 1802,
      attempts: [
        {
          outcome: "unavailable",
          provider: "vercel-ai-gateway",
          model: "openai/gpt-5",
          inputTokens: drift ? 81 : 80,
          outputTokens: 30,
          costMicrousd: 900,
        },
        {
          outcome: "completed",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          inputTokens: 70,
          outputTokens: 10,
          costMicrousd: drift ? 901 : 902,
        },
      ],
    },
  ];
  // Sanitized report wire examples. The two Anthropic cost rows are separate token types.
  const recordings = [
    { calls, nextCursor: cursor },
    {
      calls: [
        {
          feature: "rerun",
          costMicrousd: 100,
          attempts: [
            ...skipped,
            {
              outcome: "completed",
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              inputTokens: 10,
              outputTokens: 10,
              costMicrousd: 100,
            },
          ],
        },
      ],
      nextCursor: null,
    },
    {
      results: [{ model: "openai/gpt-5", total_cost: 0.001, input_tokens: 75, output_tokens: 25 }],
    },
    {
      data: [
        {
          results: [
            {
              model: "claude-sonnet-4-6",
              uncached_input_tokens: 50,
              cache_read_input_tokens: 20,
              cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 3 },
              output_tokens: 20,
            },
          ],
        },
      ],
      has_more: false,
      next_page: null,
    },
    {
      data: [
        {
          results: [
            { model: "claude-sonnet-4-6", currency: "USD", amount: "0.0800", cost_type: "tokens" },
            { model: "claude-sonnet-4-6", currency: "USD", amount: "0.0313", cost_type: "tokens" },
          ],
        },
      ],
      has_more: false,
      next_page: null,
    },
  ];
  const preload = `
    const responses = ${JSON.stringify(recordings)};
    globalThis.fetch = async (url, options) => {
      const {origin, pathname, searchParams} = new URL(url);
      console.error(JSON.stringify([origin + pathname, options.method, options.body ? JSON.parse(options.body) : Object.fromEntries(searchParams)]));
      if (pathname === "/v1/runtime/model-costs/query") return Response.json(${JSON.stringify(daily)});
      return Response.json(responses.shift());
    };
  `;
  return spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      fileURLToPath(new URL("../reconcile.mjs", import.meta.url)),
      day,
    ],
    {
      encoding: "utf8",
      env: {
        CLOCKGROVE_RUNTIME_ORIGIN: "https://world.example",
        CLOCKGROVE_SCOPES: JSON.stringify([scope]),
        CLOCKGROVE_READ_TOKEN: randomUUID(),
        VERCEL_AI_GATEWAY_API_KEY: randomUUID(),
        ANTHROPIC_ADMIN_API_KEY: randomUUID(),
      },
    },
  );
}

test("daily report accepts exactly ten percent and flags token and cost drift independently", () => {
  const normal = run(false);
  const engine = "https://world.example/v1/runtime/model-calls/search";
  const body = { version: 1, ...scope, fromMs, toMs };
  const dates = {
    starting_at: "2026-02-28T00:00:00.000Z",
    ending_at: "2026-03-01T00:00:00.000Z",
    bucket_width: "1d",
  };
  expect(
    normal.stderr
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    [engine, "POST", body],
    [engine, "POST", { ...body, cursor }],
    ["https://world.example/v1/runtime/model-costs/query", "POST", { ...body, groupBy: "day" }],
    [
      "https://ai-gateway.vercel.sh/v1/report",
      "GET",
      { start_date: day, end_date: day, group_by: "model" },
    ],
    [
      "https://api.anthropic.com/v1/organizations/usage_report/messages",
      "GET",
      { ...dates, "group_by[]": "model" },
    ],
    [
      "https://api.anthropic.com/v1/organizations/cost_report",
      "GET",
      { ...dates, "group_by[]": "description" },
    ],
  ]);
  expect(normal.status).toBe(0);
  const header =
    "2026-02-28 UTC\nprovider\tmodel\tengine_tokens\tengine_microUSD\treport_tokens\treport_microUSD\tstatus\n";
  expect(normal.stdout).toBe(
    header +
      "anthropic\tclaude-sonnet-4-6\t100\t1002\t100\t1113\tOK\nvercel-ai-gateway\topenai/gpt-5\t110\t900\t100\t1000\tOK\n",
  );
  const incomplete = run(false, true);
  expect(incomplete.status).toBe(1);
  expect(incomplete.stdout).toBe(normal.stdout + "unknown\tunattributed\t7\t13\t-\t-\tUNKNOWN\n");
  const drift = run(true);
  expect(drift.status).toBe(1);
  expect(drift.stdout).toBe(
    header +
      "anthropic\tclaude-sonnet-4-6\t100\t1001\t100\t1113\tDRIFT\nvercel-ai-gateway\topenai/gpt-5\t111\t900\t100\t1000\tDRIFT\n",
  );
});
