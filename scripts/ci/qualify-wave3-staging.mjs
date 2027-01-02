import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { root } from "./evidence.mjs";
import { observedPlacement, qualifyPlatform } from "./qualify-wave3-platform.mjs";
import { stagingOwner, stagingRuntime } from "./staging-runtime.mjs";
import checklist from "./wave3-exit-checklist.json" with { type: "json" };

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;

let stage = "setup";
async function qualify() {
  if (process.env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) {
    execFileSync(
      "pnpm",
      ["test:runtime", "apps/runtime/test/qualification.journey.postgres.test.ts"],
      { cwd: root, stdio: "inherit" },
    );
    return { hosted: "hosted only", items: [] };
  }
  const candidate = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  assert.match(candidate, /^[a-f0-9]{40}$/u);
  const { commit, runId } = JSON.parse(process.env.CLOCKGROVE_STAGING_DEPLOY);
  assert.equal(commit, candidate);
  assert.match(runId, /^[1-9]\d*$/u);
  const probe = (name) => stagingRuntime(`/v1/runtime/qualification/wave3/${name}`, candidate);
  stage = "routes";
  const { current, superseded, locationHint } = await probe("routes/finish");
  const { version } = current;
  const { nonce, version: before } = current.checkpoint;
  assert.match(version, uuid);
  assert.match(before, uuid);
  assert.notEqual(version, before);
  assert.match(nonce, uuid);
  assert.equal(locationHint, "wnam");
  const colo = observedPlacement(current);
  assert.match(current.route, /^v1-space-[a-f0-9]{64}$/u);
  assert.equal(superseded.route, current.route.replace(/^v1-/u, "v0-"));
  for (const [route, guard] of [
    [current, "current"],
    [superseded, "refused"],
  ]) {
    assert.equal(route.guard, guard);
    assert.equal(route.version, version);
    assert.equal(route.checkpoint.candidate, candidate);
    assert.equal(route.checkpoint.nonce, nonce);
    assert.equal(route.checkpoint.version, before);
    assert.notEqual(route.checkpoint.instance, route.instance);
  }
  stage = "deployment";
  // The route answers `resident` until Cloudflare parks the waiting Workflow instance; only a parked
  // instance replays its saved step on the redeployed code. Ask again until it is parked.
  let deployment = await probe("deployment/finish");
  const parkedBy = Date.now() + 20 * 60_000;
  while (deployment.workflow === "resident" && Date.now() < parkedBy) {
    await delay(30_000);
    deployment = await probe("deployment/finish");
  }
  assert.deepEqual(deployment, {
    candidate,
    nonce,
    version,
    workflow: "replayed",
  });
  stage = "services";
  const services = await probe("services");
  const { latencyMs } = services.hyperdrive;
  assert(Number.isFinite(latencyMs) && latencyMs >= 0);
  assert.deepEqual(services, {
    candidate,
    version,
    hyperdrive: { latencyMs, poolReuse: true, interrupted: true },
    alarm: "delivered",
    queue: { attempts: 2, delayed: true, dlq: "sent" },
    trace: "exported",
  });
  stage = "hibernation";
  const { probeHibernation } = await import("../../apps/runtime/local/wave5.ts");
  const revision = await probeHibernation(await stagingOwner(), { version });
  stage = "platform";
  const measurements = await qualifyPlatform(candidate, version);
  return {
    candidate,
    deploy: { commit, runId },
    version,
    before,
    nonce,
    locationHint,
    colo,
    workflow: "replayed",
    hibernation: { revision },
    services,
    measurements,
    items: checklist.hosted,
  };
}

try {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out);
  // A checklist addition needs its own observation before the dispatch can certify it.
  assert.equal(checklist.hosted.length, 8);
  const report = await qualify();
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, "wave3.json"), `${JSON.stringify(report)}\n`, { flag: "wx" });
  console.log(`Wave 3 staging qualification: ${report.hosted ?? "passed"}`);
} catch (error) {
  // Neither raw provider errors nor assertion diffs belong in the hosted log.
  console.error(
    error.message ===
      "Worker analytics query failed. Check Account Analytics Read on the staging token."
      ? error.message
      : // The stage, and a numeric check's actual value (an HTTP status) or a probe's own
        // assertion message (first line, never compared values), name the failure.
        `Wave 3 staging qualification failed during ${stage}${
          error?.code === "ERR_ASSERTION" && typeof error.actual === "number"
            ? ` (${error.operator}: ${error.actual})`
            : error?.code === "ERR_ASSERTION" && !error.generatedMessage
              ? `: ${error.message.split("\n")[0]}`
              : ""
        }`,
  );
  process.exitCode = 1;
}
