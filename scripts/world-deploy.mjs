// `pnpm world:deploy --world <dir> --environment <name> [--plan]`: deploys a developer's world
// repository (a world pack, its `deploy/` environments and a `CLOCKGROVE_COMMIT` pin) through
// Clockgrove's deploy tooling. With `--plan` it resolves the pin against this checkout, reads the
// world's environment, builds the candidate worker and plans Clockgrove's no-account provision
// (`infra:plan ci`), then reports on stdout what would be served where and what the world would own
// in its Cloudflare zone (host, DNS record, Worker route, zone rulesets and how its request budget
// is enforced: by its own Worker in a zone shared with other worlds, else by a zone ruleset), as
// OpenTofu evaluates it offline; nothing is applied and no account is needed. Without it, it runs
// the deploy (scripts/ci/deploy.mjs) of the pinned commit for that world and environment, with the
// evidence and secrets that deploy requires, and reports where the world is served. Secret values and environment contents are never printed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { requestBudgetBinding } from "../infra/check-configuration.mjs";
import { maskedOutput } from "./check-secrets.mjs";
import { assertProvisionableWorld, runDeployment } from "./ci/deploy.mjs";
import { root } from "./ci/evidence.mjs";
import { evaluatedZones, withEnvironmentPlans } from "./infra-plan.mjs";
import { readWorld, readWorldEnvironment } from "./world/repository.mjs";

const usage = "usage: pnpm world:deploy --world <dir> --environment <name> [--plan]";

function parse(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--plan") options.plan = true;
    else if ((flag === "--world" || flag === "--environment") && args[index + 1] !== undefined)
      options[flag.slice(2)] = args[++index];
    else throw new Error(usage);
  }
  if (!options.world || !options.environment) throw new Error(usage);
  return options;
}

// The build's digest, as the candidate's evidence computes it, in its own thread: the inventory's
// secret scan holds its thread for seconds (one parse of the bundled Worker), which on the main
// thread held the concurrent plan's next OpenTofu command until it ended.
function inventoryDigest(directory) {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.evidence).then(async ({ digest, fileInventory }) =>
      parentPort.postMessage(digest(JSON.stringify(await fileInventory(workerData.directory)))));`,
    {
      eval: true,
      workerData: { directory, evidence: new URL("./ci/evidence.mjs", import.meta.url).href },
    },
  );
  return new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`candidate build inventory exited (${code})`)));
  });
}

async function buildDigest() {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "clockgrove-world-build-"));
  try {
    // Asynchronous, so the offline plan runs while the bundle builds.
    const child = spawn(process.execPath, [path.join(root, "scripts/ci/build.mjs"), temporary], {
      cwd: root,
      stdio: ["ignore", process.stderr, process.stderr],
    });
    const [status] = await once(child, "exit");
    if (status !== 0) throw new Error(`candidate build failed (${status})`);
    return await inventoryDigest(temporary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function planWorldDeploy({ world: directory, environment }) {
  const world = await readWorld(directory);
  const { config } = await readWorldEnvironment(world, environment);
  // The deploy would refuse this pack before touching an account; the plan says so too.
  await assertProvisionableWorld(world.directory);
  // None reads another's output: build the candidate, plan the provision and evaluate the zone
  // together.
  const [build, plan, zones] = await Promise.all([
    buildDigest(),
    withEnvironmentPlans("ci", (next) => next()),
    evaluatedZones([{ name: environment, config }], world.slug),
  ]);
  const { zone, rateLimitRule } = zones[environment];
  return {
    world: { id: world.id, packVersion: world.packVersion },
    clockgroveCommit: world.clockgroveCommit,
    environment,
    servedAt: `https://${config.domains.runtime}`,
    buildDigest: build,
    plan,
    zone: {
      id: zone.zone_id,
      shared: zone.shared,
      host: zone.host,
      dnsRecord: zone.dns_record,
      workersRoute: zone.workers_route,
      rulesets: zone.rulesets,
      requestBudget: zone.shared
        ? { enforcedBy: "worker", host: zone.host, binding: requestBudgetBinding(config) }
        : { enforcedBy: "zone ruleset", rule: rateLimitRule },
    },
    applied: false,
  };
}

export async function deployWorld({ world: directory, environment }) {
  const world = await readWorld(directory);
  const candidate = process.env.DEPLOY_CANDIDATE?.trim() || world.clockgroveCommit;
  if (candidate !== world.clockgroveCommit)
    throw new Error("DEPLOY_CANDIDATE is not the world's pinned Clockgrove commit");
  Object.assign(process.env, {
    DEPLOY_WORLD: world.directory,
    DEPLOY_ENVIRONMENT: environment,
    DEPLOY_CANDIDATE: candidate,
  });
  // As the deploy's own entry: only its assertions are known to hold no secret.
  const { result, config } = await runDeployment().catch((error) => {
    throw error instanceof assert.AssertionError
      ? error
      : new Error("deployment held or failed: operation failed; sensitive details withheld");
  });
  return {
    world: { id: world.id, packVersion: world.packVersion },
    clockgroveCommit: world.clockgroveCommit,
    environment,
    servedAt: `https://${config.domains.runtime}`,
    status: result.status,
    applied: true,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const output = maskedOutput();
  try {
    const options = parse(process.argv.slice(2));
    const report = await (options.plan ? planWorldDeploy : deployWorld)(options);
    output.log(JSON.stringify(report, null, 2));
    output.error(
      report.applied
        ? `${report.world.id}@${report.world.packVersion} (${report.environment}) is served at ${report.servedAt}`
        : `${report.world.id}@${report.world.packVersion} (${report.environment}) would be served at ${report.servedAt}; nothing applied`,
    );
  } catch (error) {
    // A schema refusal names the offending fields' paths and unrecognized keys; keep it one line.
    output.fail("world:deploy", error, (message) => message.replace(/\s*\n\s*/g, " "));
  }
}
