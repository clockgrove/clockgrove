// Start keeps the scene socket open while the approved runner observes a staging redeploy.
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { root } from "./evidence.mjs";

const fixture = path.join(root, "worlds/fixture");

async function local(phase, probe) {
  const { runLocalWorld } = await import("../../apps/runtime/local/world.ts");
  const ready = Promise.withResolvers();
  const stop = Promise.withResolvers();
  const running = runLocalWorld(
    { pack: fixture, port: 0, requestsPerMinute: 10_000, sessionMs: 5 * 60_000 },
    ready.resolve,
    stop.promise,
  );
  try {
    const line = await Promise.race([
      ready.promise,
      running.then(() => {
        throw new Error("local world stopped");
      }),
    ]);
    const access = {
      origin: line.origin,
      scope: line.scope,
      token: line.owner.credential,
      hosted: false,
    };
    // The disposable world starts afresh on each invocation.
    const start = await probe({ ...access, phase: "start" });
    const result = phase === "start" ? start : await probe({ ...access, phase, start });
    const { attachmentId: _id, ...localResult } = result;
    return { phase, environment: "local", ...localResult };
  } finally {
    stop.resolve();
    await running;
  }
}

// The staging database owner replaces a single operational row, outside the world schemas.
// A release rerun reuses the run id, so order deployments by job completion.
export async function checkpoint(client, scope, deploy, saved) {
  if (saved !== undefined) {
    assert.equal(saved.redeploy.commit, deploy.commit);
    await client.query(
      `INSERT INTO clockgrove_qualification.wave5_checkpoint VALUES (true, $1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (singleton) DO UPDATE SET scope = EXCLUDED.scope, candidate = EXCLUDED.candidate,
        run_id = EXCLUDED.run_id, completed_at = EXCLUDED.completed_at, revision = EXCLUDED.revision,
        redeploy_run_id = EXCLUDED.redeploy_run_id, redeployed_at = EXCLUDED.redeployed_at,
        attachment_id = EXCLUDED.attachment_id`,
      [
        scope,
        deploy.commit,
        deploy.runId,
        deploy.completedAt,
        saved.redeploy.runId,
        saved.redeploy.completedAt,
        saved.revision,
        saved.attachmentId,
      ],
    );
    return;
  }
  const { rows } = await client.query(
    `SELECT run_id, completed_at, revision::text AS revision, attachment_id
    FROM clockgrove_qualification.wave5_checkpoint WHERE scope = $1 AND candidate = $2 AND completed_at < $3
      AND redeployed_at = $3 AND redeploy_run_id = $4`,
    [scope, deploy.commit, deploy.completedAt, deploy.runId],
  );
  assert.equal(rows.length, 1, "expected a start on this candidate before redeploy");
  return {
    runId: rows[0].run_id,
    completedAt: rows[0].completed_at,
    revision: rows[0].revision,
    attachmentId: rows[0].attachment_id,
  };
}

async function stagingCheckpoint(world, scope, deploy, saved) {
  const { withEnvironmentDatabase } = await import("../infra-plan.mjs");
  const { Client } = createRequire(path.join(root, "apps/runtime/package.json"))("pg");
  const connectionString = await withEnvironmentDatabase("staging", async (url) => url, world);
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("SET ROLE clockgrove_migrator");
    return await checkpoint(client, scope, deploy, saved);
  } finally {
    await client.end();
  }
}

function checkDeploy({ runId, completedAt }) {
  assert(typeof runId === "string" && /^[1-9]\d*$/u.test(runId));
  assert(typeof completedAt === "string");
  assert.match(completedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u);
  assert.equal(new Date(completedAt).toISOString().slice(0, 19), completedAt.slice(0, 19));
}

async function readRedeploy(out, deploy) {
  const next = JSON.parse(await readFile(path.join(out, "wave5-redeploy.json"), "utf8"));
  checkDeploy(next);
  assert.equal(next.commit, deploy.commit);
  assert(Date.parse(next.completedAt) > Date.parse(deploy.completedAt));
  return next;
}

// The runner calls this only after rechecking the observed redeployment.
export async function publishWave5Start(out, deploy) {
  const evidence = JSON.parse(await readFile(path.join(out, "wave5-start.json"), "utf8"));
  assert.equal(evidence.phase, "start");
  assert.equal(evidence.environment, "staging");
  assert.equal(evidence.hibernation, "passed");
  assert.equal(evidence.candidate, deploy.commit);
  assert.deepEqual(evidence.deploy, {
    commit: deploy.commit,
    runId: deploy.runId,
    completedAt: deploy.completedAt,
  });
  assert.deepEqual(evidence.redeploy, await readRedeploy(out, deploy));
  assert(/^\d+$/u.test(evidence.revision));
  const { readWorld } = await import("../world/repository.mjs");
  const world = await readWorld(fixture, { commit: deploy.commit });
  await stagingCheckpoint(world, evidence.scope, deploy, evidence);
}

async function staging(out, phase, probe, { mintTestOwnerToken, worldScope }) {
  const { readWorld, readWorldEnvironment } = await import("../world/repository.mjs");
  assert.equal(path.resolve(process.env.CLOCKGROVE_CLOUD_WORLD), fixture);
  const world = await readWorld(fixture);
  const { commit, runId, completedAt } = JSON.parse(process.env.CLOCKGROVE_STAGING_DEPLOY);
  assert.equal(commit, world.clockgroveCommit);
  checkDeploy({ runId, completedAt });
  const deploy = { commit, runId, completedAt };
  const { config } = await readWorldEnvironment(world, "staging");
  const { testOwner, trustedIssuers } = config.authentication;
  const issuer = trustedIssuers.find((entry) => entry.issuer === testOwner.issuer);
  const scope = await worldScope(world.directory);
  const start = phase === "finish" ? await stagingCheckpoint(world, scope, deploy) : undefined;
  let redeploy;
  const waitForRedeploy = async (signal) => {
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "wave5-ready.json"), JSON.stringify(deploy), { flag: "wx" });
    // Poll only the local runner signal, bounded by the probe deadline.
    while (true) {
      signal.throwIfAborted();
      try {
        await access(path.join(out, "wave5-aborted.json"));
        throw new Error("staging redeploy monitor failed");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      try {
        redeploy = await readRedeploy(out, deploy);
        return;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await delay(3000, undefined, { signal });
    }
  };
  // Start allows 100 minutes for the operator and deploy plus five for setup.
  const { token } = await mintTestOwnerToken(
    issuer,
    testOwner.subject,
    process.env.TRUSTED_ISSUER_KEYS,
    (phase === "start" ? 105 : 5) * 60,
  );
  const result = await probe({
    phase,
    origin: `https://${config.domains.runtime}`,
    scope,
    token,
    hosted: true,
    ...(phase === "start" ? { waitForRedeploy } : {}),
    start,
  });
  assert.equal(result.hibernation, "passed");
  if (phase === "finish") assert.equal(result.conversation, "passed");
  else assert(redeploy);
  return {
    phase,
    environment: "staging",
    candidate: commit,
    deploy,
    redeploy,
    scope,
    start,
    ...result,
  };
}

async function main([phase, ...args]) {
  const {
    values: { out },
  } = parseArgs({ args, options: { out: { type: "string" } } });
  assert(out && (phase === "start" || phase === "finish"));
  const env = process.env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  assert(env === undefined || env === "staging");
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { probeWave5 } = await import("../../apps/runtime/local/wave5.ts");
  const hostedFixture = {
    ...(await import("../../apps/runtime/local/hosted-fixture.ts")),
    ...(await import("../../apps/runtime/local/world-pack.ts")),
  };
  const evidence =
    env === undefined
      ? await local(phase, probeWave5)
      : await staging(out, phase, probeWave5, hostedFixture);
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, `wave5-${phase}.json`), `${JSON.stringify(evidence)}\n`, {
    flag: "wx",
  });
  if (env === undefined) {
    console.log("Scene hibernation and redeploy: hosted only");
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    // Staging's provider and database errors can include connection details; a local fixture's have none.
    if (process.env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) console.error(error);
    console.error(
      "Wave 5 qualification failed. Check the fixture, dispatch order and staging deploy.",
    );
    process.exitCode = 1;
  });
}
