import Anthropic from "@anthropic-ai/sdk";
import { createGateway } from "ai";
import { z } from "zod";

const name = z
  .string()
  .min(1)
  .regex(/^[^\s\p{Cc}]+$/u);
const scope = z.strictObject({ tenantId: name, worldId: name, timelineId: name, spaceId: name });
const count = z.int().nonnegative();
const calls = z.object({
  calls: z.array(
    z.object({
      attempts: z.array(
        z.object({
          provider: z.enum(["anthropic", "vercel-ai-gateway"]),
          model: name,
          inputTokens: count.nullable(),
          outputTokens: count.nullable(),
          costMicrousd: count.nullable(),
        }),
      ),
    }),
  ),
  nextCursor: z
    .object({ recordedAt: name, callId: name, invocationId: name.optional() })
    .nullable(),
});
const report = z.object({
  data: z.array(z.object({ results: z.array(z.object({}).passthrough()) })),
  has_more: z.boolean(),
  next_page: z.string().min(1).nullable(),
});
const usage = z.object({
  model: name,
  uncached_input_tokens: count,
  cache_read_input_tokens: count,
  cache_creation: z.object({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count }),
  output_tokens: count,
});
const cost = z.object({
  model: name.nullable(),
  amount: z.string().regex(/^\d+(\.\d+)?$/u),
  currency: z.literal("USD"),
});

// Decision: cap even a non-terminating cursor chain at five minutes, leaving setup time in CI.
const deadline = AbortSignal.timeout(5 * 60_000);
function read(url, init) {
  deadline.throwIfAborted();
  return fetch(url, { ...init, signal: deadline, redirect: "error" });
}

function required(key) {
  return z.string().min(1).parse(process.env[key]);
}

const rows = new Map();
function totals(provider, model) {
  const key = `${provider}\t${model}`;
  if (!rows.has(key))
    rows.set(key, {
      tokens: 0,
      microusd: 0,
      reportedTokens: 0,
      reportedMicrousd: 0n,
      unknown: false,
    });
  return rows.get(key);
}

async function engine(fromMs, toMs) {
  const origin = new URL(required("CLOCKGROVE_RUNTIME_ORIGIN"));
  if (origin.protocol !== "https:") throw new Error();
  const token = required("CLOCKGROVE_READ_TOKEN");
  const scopes = z
    .array(scope)
    .min(1)
    .parse(JSON.parse(required("CLOCKGROVE_SCOPES")));
  const seen = new Set();
  for (const ids of scopes) {
    const id = JSON.stringify(ids);
    if (seen.has(id)) throw new Error();
    seen.add(id);
    let cursor;
    do {
      const response = await read(new URL("/v1/runtime/model-calls/search", origin), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...ids, fromMs, toMs, cursor }),
      });
      if (!response.ok) throw new Error();
      const page = calls.parse(await response.json());
      for (const call of page.calls) {
        for (const attempt of call.attempts) {
          const row = totals(attempt.provider, attempt.model);
          const { inputTokens, outputTokens, costMicrousd } = attempt;
          row.tokens += (inputTokens ?? 0) + (outputTokens ?? 0);
          row.microusd += costMicrousd ?? 0;
          row.unknown ||= inputTokens === null || outputTokens === null || costMicrousd === null;
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
}

async function gateway(day) {
  const client = createGateway({ apiKey: required("VERCEL_AI_GATEWAY_API_KEY"), fetch: read });
  // The Gateway end date is inclusive.
  const { results } = await client.getSpendReport({
    startDate: day,
    endDate: day,
    groupBy: "model",
  });
  for (const result of results) {
    const row = totals("vercel-ai-gateway", name.parse(result.model));
    row.reportedTokens += count.parse(result.inputTokens) + count.parse(result.outputTokens);
    row.reportedMicrousd += priceUnits(z.number().nonnegative().parse(result.totalCost), 6);
  }
}

async function anthropic(fromMs, toMs) {
  const client = new Anthropic({
    apiKey: required("ANTHROPIC_ADMIN_API_KEY"),
    baseURL: "https://api.anthropic.com",
    fetch: read,
    maxRetries: 0,
    logLevel: "off",
  });
  // The SDK's analytics resources target Enterprise endpoints, so use its generic GET for Admin.
  for (const [path, group] of [
    ["usage_report/messages", "model"],
    ["cost_report", "description"],
  ]) {
    let page;
    do {
      const result = report.parse(
        await client.get(`/v1/organizations/${path}`, {
          query: {
            starting_at: new Date(fromMs).toISOString(),
            ending_at: new Date(toMs).toISOString(),
            bucket_width: "1d",
            group_by: [group],
            page,
          },
        }),
      );
      for (const bucket of result.data) {
        for (const item of bucket.results) {
          if (group === "model") {
            const u = usage.parse(item);
            totals("anthropic", u.model).reportedTokens +=
              u.uncached_input_tokens +
              u.cache_read_input_tokens +
              u.cache_creation.ephemeral_5m_input_tokens +
              u.cache_creation.ephemeral_1h_input_tokens +
              u.output_tokens;
          } else {
            const c = cost.parse(item);
            // The Admin cost report uses decimal cents. Non-model charges have no model.
            if (c.model !== null)
              totals("anthropic", c.model).reportedMicrousd += priceUnits(c.amount, 4);
          }
        }
      }
      page = result.has_more ? z.string().min(1).parse(result.next_page) : null;
    } while (page);
  }
}

// Retain fractional microdollars through comparison. Decision: accept up to 12 decimal
// places below a microdollar and fail instead of silently rounding finer reports.
const scale = 10n ** 12n;
function priceUnits(amount, shift) {
  const [mantissa, exponent = "0"] = String(amount).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return BigInt(whole + fraction) * 10n ** BigInt(12 + shift + Number(exponent) - fraction.length);
}

function displayPrice(value) {
  const fraction = String(value % scale)
    .padStart(12, "0")
    .replace(/0+$/u, "");
  return String(value / scale) + (fraction ? `.${fraction}` : "");
}

function differs(actual, reported) {
  const difference = actual > reported ? actual - reported : reported - actual;
  return difference * 10n > reported;
}

function print(day) {
  console.log(
    `${day} UTC\nprovider\tmodel\tengine_tokens\tengine_microUSD\treport_tokens\treport_microUSD\tstatus`,
  );
  for (const key of [...rows.keys()].sort()) {
    const { tokens, microusd, reportedTokens, reportedMicrousd, unknown } = rows.get(key);
    const price = displayPrice(reportedMicrousd);
    const flag =
      differs(BigInt(count.parse(tokens)), BigInt(count.parse(reportedTokens))) ||
      differs(BigInt(count.parse(microusd)) * scale, reportedMicrousd);
    const status = unknown ? "UNKNOWN" : flag ? "DRIFT" : "OK";
    console.log([key, tokens, microusd, reportedTokens, price, status].join("\t"));
    if (status !== "OK") process.exitCode = 1;
  }
}

let stage = "date (expected YYYY-MM-DD)";
try {
  const [day] = z.tuple([z.iso.date()]).parse(process.argv.slice(2));
  const start = Date.parse(day);
  const end = start + 86_400_000;
  stage = "hosted world";
  await engine(start, end);
  stage = "Vercel AI Gateway";
  await gateway(day);
  stage = "Anthropic";
  await anthropic(start, end);
  stage = "daily totals";
  print(day);
} catch {
  console.error(`Reconciliation failed at ${stage}`);
  process.exitCode = 2;
}
