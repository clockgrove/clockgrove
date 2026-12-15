import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { root } from "./evidence.mjs";
import { stagingRuntime } from "./staging-runtime.mjs";
import { compressedBytes } from "./wave3-bundle.mjs";
import { workersLogsRefusal } from "./workers-logs.mjs";

// One group per version and invocation type. Only fetches are driven by these loads.
const query = `query Wave3($account: string!, $script: string!, $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: 100, filter: {
        scriptName: $script, datetime_geq: $from, datetime_lt: $to
      }) {
        dimensions { eventType scriptVersion }
        avg { sampleInterval }
        max { cpuTime memoryUsageBytes wallTime }
        sum { requests errors subrequests }
      }
    }
  }
}`;

const analyticsFailure =
  "Worker analytics query failed. Check Account Analytics Read on the staging token.";

export function platformMeasurement(response, version, requests, bundleBytes) {
  assert(!response.errors?.length, analyticsFailure);
  const accounts = response.data?.viewer?.accounts;
  assert(accounts?.length === 1, "missing staging account");
  const rows = accounts[0].workersInvocationsAdaptive;
  assert(Array.isArray(rows) && rows.length < 100, "missing or truncated Worker analytics");
  const fetches = rows.filter((row) => row.dimensions.eventType === "fetch");
  if (!fetches.length) return undefined;
  const [{ dimensions, avg, max, sum }] = fetches;
  assert(fetches.length === 1 && dimensions.scriptVersion === version, "unexpected Worker version");
  assert(avg.sampleInterval === 1 && sum.errors === 0, "sampled or failed Worker requests");
  assert(
    Number.isSafeInteger(sum.requests) && sum.requests >= 0 && sum.requests <= requests,
    "unexpected Worker traffic",
  );
  if (sum.requests < requests) return undefined;
  // Workers Analytics reports both peak durations in microseconds.
  assert(
    [max.cpuTime, max.wallTime, max.memoryUsageBytes, sum.subrequests].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) && max.memoryUsageBytes > 0,
    "missing Worker counters",
  );
  return {
    cpuMs: max.cpuTime / 1000,
    memoryBytes: max.memoryUsageBytes,
    subrequests: sum.subrequests,
    wallMs: max.wallTime / 1000,
    bundleBytes,
  };
}

// Only invocation records count. Application logs can share their event type.
// https://developers.cloudflare.com/workers/observability/logs/workers-logs/
export function verifyProbeWindow(response, version, urls) {
  const events = response.result?.events?.events;
  assert(
    response.success && Array.isArray(events) && events.length < 100,
    "missing or truncated Workers Logs",
  );
  const pending = new Set(urls);
  assert(pending.size === urls.length, "duplicate probe marker");
  for (const event of events) {
    if (event.$metadata?.type !== "cf-worker-event") continue;
    const worker = event.$workers;
    assert(
      worker?.eventType === "fetch" &&
        worker.scriptVersion?.id === version &&
        worker.event?.request?.method === "POST" &&
        pending.delete(worker.event.request.url),
      "unexpected Worker traffic",
    );
  }
  assert(pending.size === 0, "missing probe invocation");
}

async function observe(variables, version, urls, bundleBytes) {
  // Allow the full cloud-suite ingestion minute before reading either dataset.
  // Query all fetches, never just those containing the markers.
  await delay(60_000);
  const { account, script, from, to } = variables;
  const post = (endpoint, body) =>
    fetch(`https://api.cloudflare.com/client/v4/${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  const logs = await post(`accounts/${account}/workers/observability/telemetry/query`, {
    queryId: "clockgrove-wave3-load",
    timeframe: { from: Date.parse(from), to: Date.parse(to) },
    view: "events",
    limit: 100,
    dry: true,
    parameters: {
      filters: [
        { key: "$workers.scriptName", operation: "eq", type: "string", value: script },
        { key: "$workers.eventType", operation: "eq", type: "string", value: "fetch" },
      ],
    },
  });
  if (!logs.ok) throw new Error(await workersLogsRefusal(logs));
  verifyProbeWindow(await logs.json(), version, urls);
  const response = await post("graphql", { query, variables });
  assert(response.ok, analyticsFailure);
  const result = platformMeasurement(await response.json(), version, urls.length, bundleBytes);
  assert(result, "incomplete Worker analytics");
  return result;
}

export async function qualifyPlatform(candidate, version) {
  const directory = path.join(root, "worlds/fixture");
  assert(
    process.env.CLOCKGROVE_CLOUD_ENVIRONMENT === "staging" && process.env.CLOUDFLARE_API_TOKEN,
  );
  assert(path.resolve(process.env.CLOCKGROVE_CLOUD_WORLD) === directory);
  assert(
    /^[a-f0-9]{40}$/u.test(candidate) &&
      typeof version === "string" &&
      version.trim() &&
      version !== "hosted only",
  );
  const environment = await readWorldEnvironment(await readWorld(directory), "staging");
  const { config } = environment;
  const script = config.resources.worker;
  const bundleBytes = await compressedBytes(environment);
  const account = config.safeIds.cloudflareAccountId;
  const measurements = {};
  // Bounded points from apps/runtime/test/load-curves.long-run.test.ts, one request
  // per weather command or one two-minute advance. Use disjoint whole-second windows.
  for (const [load, requests, clients] of [
    ["hotSpace", 32, 4],
    ["catchUpStorm", 1, 1],
  ]) {
    // Staging limits /v1 to ten requests per ten seconds per IP and colo
    // (infra/opentofu/main.tf). Leave a full window after any previous probes.
    const gap = 11_000;
    await delay(gap);
    const urls = [];
    const from = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
    for (let sent = 0; sent < requests; sent += clients) {
      if (sent) await delay(gap);
      await Promise.all(
        Array.from({ length: clients }, async () => {
          // Alphabetic markers avoid Workers Logs' redaction of ID-like URL values.
          const probe = Array.from({ length: 20 }, () =>
            String.fromCharCode(97 + randomInt(26)),
          ).join("");
          const route = `/v1/runtime/qualification/wave3/load/${load}?probe=${probe}`;
          urls.push(`https://${config.domains.runtime}${route}`);
          const result = await stagingRuntime(route, candidate);
          const { commands } = result;
          assert(
            Number.isSafeInteger(commands) &&
              commands > 0 &&
              (load !== "hotSpace" || commands === 1),
          );
          assert.deepEqual(result, { candidate, version, load, commands });
        }),
      );
    }
    const to = new Date((Math.floor(Date.now() / 1000) + 1) * 1000).toISOString();
    measurements[load] = await observe({ account, script, from, to }, version, urls, bundleBytes);
  }
  return measurements;
}
