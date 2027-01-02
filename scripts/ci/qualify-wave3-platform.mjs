import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { root } from "./evidence.mjs";
import { stagingRuntime } from "./staging-runtime.mjs";
import { compressedBytes } from "./wave3-bundle.mjs";
import { workersLogsRefusal } from "./workers-logs.mjs";

// One group per version and invocation type: the Worker's own invocations (fetch, its crons), and
// the SpaceDO's RPCs and alarm, which Cloudflare reports only in the Durable Object dataset
// (observed on staging: 32 hot-space RPCs there, none in workersInvocationsAdaptive).
const query = `query Wave3($account: string!, $script: string!, $object: string!, $from: Time!, $to: Time!) {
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
      durableObjectsInvocationsAdaptiveGroups(limit: 100, filter: {
        scriptName: $script, objectId: $object, datetime_geq: $from, datetime_lt: $to
      }) {
        dimensions { type scriptVersion }
        avg { sampleInterval }
        max { wallTime }
        sum { requests errors }
        quantiles { cpuTimeP999 }
      }
    }
  }
}`;

const analyticsFailure =
  "Worker analytics query failed. Check Account Analytics Read on the staging token.";

export function observedPlacement(current) {
  assert.match(current.colo, /^[A-Z]{3}$/u, "missing SpaceDO placement");
  return current.colo;
}

const invocationType = (type) => (type === "jsrpc" ? "rpc" : type);
// The Worker's own cron triggers fire every two or three minutes, so one lands in most probe
// windows; they are no probe's traffic. Worker analytics names them `cron` (observed on staging),
// Workers Logs `scheduled`.
const cronTrigger = (type) => type === "cron" || type === "scheduled";

export function platformMeasurement(response, version, expected, bundleBytes) {
  assert(!response.errors?.length, analyticsFailure);
  const accounts = response.data?.viewer?.accounts;
  assert(accounts?.length === 1, "missing staging account");
  const workerRows = accounts[0].workersInvocationsAdaptive;
  const objectRows = accounts[0].durableObjectsInvocationsAdaptiveGroups;
  assert(
    [workerRows, objectRows].every((rows) => Array.isArray(rows) && rows.length < 100),
    "missing or truncated Worker analytics",
  );
  const pending = new Map(Object.entries(expected));
  // Counts one group of expected invocations; false while they are still being ingested.
  const count = (type, scriptVersion, sampleInterval, requests, errors) => {
    const wanted = pending.get(type);
    assert(scriptVersion === version, "unexpected Worker version");
    assert(sampleInterval === 1 && errors === 0, "sampled or failed Worker requests");
    assert(
      Number.isSafeInteger(requests) && requests >= 0 && requests <= wanted,
      "unexpected Worker traffic",
    );
    if (requests < wanted) return false;
    pending.delete(type);
    return true;
  };
  let cpuMs = 0;
  let memoryBytes = 0;
  let wallMs = 0;
  let subrequests = 0;
  for (const { dimensions, avg, max, sum } of workerRows) {
    if (cronTrigger(dimensions.eventType)) continue;
    // The SpaceDO's invocations belong to the Durable Object dataset only.
    const type = invocationType(dimensions.eventType);
    assert(type === "fetch", "unexpected Worker traffic");
    if (!count(type, dimensions.scriptVersion, avg.sampleInterval, sum.requests, sum.errors))
      return undefined;
    // Workers Analytics reports both peak durations in microseconds.
    assert(
      [max.cpuTime, max.wallTime, max.memoryUsageBytes, sum.subrequests].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) && max.memoryUsageBytes > 0,
      "missing Worker counters",
    );
    cpuMs = Math.max(cpuMs, max.cpuTime / 1000);
    wallMs = Math.max(wallMs, max.wallTime / 1000);
    memoryBytes = Math.max(memoryBytes, max.memoryUsageBytes);
    subrequests += sum.subrequests;
  }
  for (const { dimensions, avg, max, sum, quantiles } of objectRows) {
    const type = invocationType(dimensions.type);
    assert(type === "rpc" || type === "alarm", "unexpected Worker traffic");
    if (!count(type, dimensions.scriptVersion, avg.sampleInterval, sum.requests, sum.errors))
      return undefined;
    // The Durable Object dataset has no peak CPU or memory: its 99.9th CPU percentile (microseconds)
    // stands in for the peak, and its peak wall time is reported in microseconds too.
    assert(
      [quantiles.cpuTimeP999, max.wallTime].every((n) => Number.isFinite(n) && n >= 0),
      "missing Worker counters",
    );
    cpuMs = Math.max(cpuMs, quantiles.cpuTimeP999 / 1000);
    wallMs = Math.max(wallMs, max.wallTime / 1000);
  }
  if (pending.size) return undefined;
  return { cpuMs, memoryBytes, subrequests, wallMs, bundleBytes };
}

// Only invocation records count. Application logs can share their event type.
// https://developers.cloudflare.com/workers/observability/logs/workers-logs/
export function verifyProbeWindow(response, version, urls, objectId, load) {
  const events = response.result?.events?.events;
  assert(
    response.success && Array.isArray(events) && events.length < 100,
    "missing or truncated Workers Logs",
  );
  const pending = new Set(urls);
  assert(pending.size === urls.length, "duplicate probe marker");
  assert.match(objectId, /^[a-f0-9]{64}$/u);
  const expected = { fetch: urls.length, rpc: urls.length };
  if (load === "catchUpStorm") expected.alarm = 1;
  const remaining = new Map(Object.entries(expected));
  for (const event of events) {
    if (event.$metadata?.type !== "cf-worker-event") continue;
    const worker = event.$workers;
    if (cronTrigger(worker?.eventType)) continue;
    const type = invocationType(worker?.eventType);
    const count = remaining.get(type);
    assert(
      worker?.scriptVersion?.id === version &&
        count > 0 &&
        (type === "fetch"
          ? worker.event?.request?.method === "POST" && pending.delete(worker.event.request.url)
          : worker.durableObjectId === objectId),
      "unexpected Worker traffic",
    );
    remaining.set(type, count - 1);
  }
  assert(
    [...remaining.values()].every((count) => count === 0),
    "missing probe invocation",
  );
  return expected;
}

async function observe(variables, version, urls, objectId, load, bundleBytes) {
  // Allow the full cloud-suite ingestion minute before reading either dataset.
  // Query all invocations, never just those containing the markers.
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
        { key: "$metadata.type", operation: "eq", type: "string", value: "cf-worker-event" },
      ],
    },
  });
  if (!logs.ok) throw new Error(await workersLogsRefusal(logs));
  const expected = verifyProbeWindow(await logs.json(), version, urls, objectId, load);
  const response = await post("graphql", { query, variables: { ...variables, object: objectId } });
  assert(response.ok, analyticsFailure);
  const result = platformMeasurement(await response.json(), version, expected, bundleBytes);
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
  let objectId;
  let mailboxDepthMax = 0;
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
          const { commands, depth } = result;
          objectId ??= result.objectId;
          assert.match(objectId, /^[a-f0-9]{64}$/u);
          if (load === "hotSpace") {
            assert(Number.isSafeInteger(depth) && depth >= 1 && depth <= clients);
            mailboxDepthMax = Math.max(mailboxDepthMax, depth);
          }
          assert(
            Number.isSafeInteger(commands) &&
              commands > 0 &&
              (load !== "hotSpace" || commands === 1),
          );
          assert.deepEqual(result, {
            candidate,
            version,
            load,
            commands,
            objectId,
            ...(load === "hotSpace" ? { depth } : {}),
          });
        }),
      );
    }
    const to = new Date((Math.floor(Date.now() / 1000) + 1) * 1000).toISOString();
    if (load === "hotSpace") assert(mailboxDepthMax > 1, "missing mailbox contention");
    measurements[load] = await observe(
      { account, script, from, to },
      version,
      urls,
      objectId,
      load,
      bundleBytes,
    );
    if (load === "hotSpace") measurements[load].mailboxDepthMax = mailboxDepthMax;
  }
  return measurements;
}
