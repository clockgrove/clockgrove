import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readWorld, readWorldEnvironment } from "../world/repository.mjs";
import { root } from "./evidence.mjs";
import { stagingRuntime } from "./staging-runtime.mjs";

async function compressedBytes(config, worker) {
  const directory = await mkdtemp(path.join(tmpdir(), "wave3-bundle-"));
  try {
    const output = path.join(directory, "wrangler.jsonl");
    // Keep Wrangler's exact gzip byte count, not the rounded KiB in the console.
    const built = spawnSync(
      path.join(root, "node_modules/.bin/wrangler"),
      ["deploy", "--config", config, "--dry-run", "--outdir", path.join(directory, "build")],
      {
        cwd: root,
        stdio: "ignore",
        env: {
          PATH: process.env.PATH,
          HOME: directory,
          TMPDIR: directory,
          WRANGLER_SEND_METRICS: "false",
          WRANGLER_OUTPUT_FILE_PATH: output,
        },
      },
    );
    assert(built.status === 0, "staging bundle failed");
    const records = (await readFile(output, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const bytes = records.find((r) => r.type === "deploy" && r.worker_name === worker)?.bundle_size
      ?.gzip_bytes;
    assert(Number.isSafeInteger(bytes) && bytes > 0, "missing staging bundle size");
    return bytes;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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

export function platformMeasurement(response, version, requests, bundleBytes) {
  assert(!response.errors?.length, "Worker analytics query failed");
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

async function observe(variables, version, requests, bundleBytes) {
  // Same ingestion allowance as tests/cloud/environment.journey.test.mjs. At most
  // twelve queries five seconds apart, never replay a load to fill missing data.
  const signal = AbortSignal.timeout(60_000);
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await delay(5000, undefined, { signal });
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      redirect: "error",
      signal,
    });
    assert(response.ok, "Worker analytics unavailable");
    const result = platformMeasurement(await response.json(), version, requests, bundleBytes);
    if (result) return result;
  }
  throw new Error("incomplete Worker analytics");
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
  const { config, files } = await readWorldEnvironment(await readWorld(directory), "staging");
  const script = config.resources.worker;
  const bundleBytes = await compressedBytes(path.join(directory, files.wrangler), script);
  const account = config.safeIds.cloudflareAccountId;
  const measurements = {};
  // Bounded points from apps/runtime/test/load-curves.long-run.test.ts, one request
  // per weather command or one two-minute advance. Use disjoint whole-second windows.
  for (const [load, requests, clients] of [
    ["hotSpace", 32, 4],
    ["catchUpStorm", 1, 1],
  ]) {
    await delay(1000);
    const from = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
    for (let sent = 0; sent < requests; sent += clients) {
      await Promise.all(
        Array.from({ length: clients }, async () => {
          const result = await stagingRuntime(
            `/v1/runtime/qualification/wave3/load/${load}`,
            candidate,
          );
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
    await delay(1000);
    measurements[load] = await observe(
      { account, script, from, to },
      version,
      requests,
      bundleBytes,
    );
  }
  return measurements;
}
