// `pnpm world:deploy --world <dir> --environment <name> [--plan]`: deploys a developer's world
// repository (a world pack, its `deploy/` environments and a `CLOCKGROVE_COMMIT` pin) through
// Clockgrove's deploy tooling. With `--plan` it resolves the pin against this checkout, reads the
// world's environment, builds the candidate worker and plans that environment offline from no state
// (no account or credential but a named model gateway's key, which it checks is present), then
// reports on stdout what would be served where and every zone
// resource the world would own; nothing is applied. Without it, it runs the deploy (scripts/ci/deploy.mjs) of the pinned commit
// for that world and environment, with the evidence and secrets that deploy requires, and reports
// where the world is served. Secret values and environment contents are never printed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { maskedOutput } from "./check-secrets.mjs";
import {
  assertProvisionableWorld,
  mediaSearchBindings,
  modelGatewaySecrets,
  runDeployment,
} from "./ci/deploy.mjs";
import { deployScope } from "./ci/deployment-authority.mjs";
import { root } from "./ci/evidence.mjs";
import { mcpAppsReport, readMcpApps } from "./ci/mcp-apps-deploy.mjs";
import {
  assertMediaDeskReady,
  mediaDeskPlan,
  mediaDeskWorldFiles,
} from "./ci/media-desk-deploy.mjs";
import { factoryDeployment } from "./ci/media-factory-deploy.mjs";
import { planWorldOffline, summarizePlan } from "./infra-plan.mjs";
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

// Every planned resource that lives in the world's zone, with its record name or route pattern. An
// account-scoped resource whose schema also has a `zone_id` plans it as null and is left out.
function zoneResources(proposed, zoneId) {
  const resources = (module) => [
    ...(module?.resources ?? []),
    ...(module?.child_modules ?? []).flatMap(resources),
  ];
  return resources(proposed.planned_values?.root_module)
    .filter(({ values }) => values?.zone_id === zoneId)
    .map(({ address, values }) => ({ address, name: values.name ?? values.pattern }))
    .sort((a, b) => a.address.localeCompare(b.address));
}

export async function planWorldDeploy({ world: directory, environment }) {
  const world = await readWorld(directory);
  const { config, secrets, wrangler } = await readWorldEnvironment(world, environment).catch(
    (error) => {
      throw environmentRefusal(error) ?? error;
    },
  );
  // The deploy would refuse this pack, a named model gateway without its key, or a media desk
  // missing a secret or with a look file it can't read, before touching an account; the plan says so too.
  modelGatewaySecrets(config, secrets, process.env);
  const factory = factoryDeployment(config, secrets, process.env, root);
  assertMediaDeskReady(config, secrets, process.env);
  const deskFiles = await mediaDeskWorldFiles(config, world.directory);
  const pack = await assertProvisionableWorld(world.directory);
  mediaSearchBindings(config, secrets, process.env, pack.world);
  const apps = await readMcpApps(config, world.directory, wrangler);
  // Neither reads the other's output: build the candidate and plan the environment together. Both
  // settle before any failure is reported, so a failed plan never exits under a running build,
  // which would leave its fixed output directory in the checkout.
  const [build, proposed] = (
    await Promise.allSettled([
      buildDigest(),
      planWorldOffline({ scope: deployScope(world, environment), config }),
    ])
  ).map((settled) => {
    if (settled.status === "rejected") throw settled.reason;
    return settled.value;
  });
  return {
    world: { id: world.id, packVersion: world.packVersion },
    clockgroveCommit: world.clockgroveCommit,
    environment,
    servedAt: `https://${config.domains.runtime}`,
    buildDigest: build,
    plan: summarizePlan(environment, proposed),
    // Published by the deploy with Wrangler, after OpenTofu's stages: not in the plan above.
    ...(factory && { mediaFactory: factory.plan }),
    ...(config.mediaDesk
      ? { mediaDesk: mediaDeskPlan(config, world, environment, deskFiles) }
      : {}),
    ...(apps.length > 0 ? { mcpApps: mcpAppsReport(apps) } : {}),
    zone: {
      id: config.safeIds.cloudflareZoneId,
      resources: zoneResources(proposed, config.safeIds.cloudflareZoneId),
    },
    applied: false,
  };
}

/**
 * A refusal of the world's environment file, kept through the deploy's error boundary: it names each
 * refused field and what is expected there. Only that file's schema may be reported this way.
 * @param {unknown} error
 */
export function environmentRefusal(error) {
  const issues = /** @type {{ name?: unknown, issues?: unknown }} */ (error ?? {}).issues;
  if (/** @type {{ name?: unknown }} */ (error ?? {}).name !== "ZodError" || !Array.isArray(issues))
    return undefined;
  const fields = issues.map(
    ({ path, message }) => `${path.join(".") || "environment"}: ${message}`,
  );
  return new assert.AssertionError({ message: `deployment refused: ${fields.join("; ")}` });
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
  await readWorldEnvironment(world, environment).catch((error) => {
    throw environmentRefusal(error) ?? error;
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
