// `pnpm infra:plan <environment> [--world <dir>]`: a read-only OpenTofu plan of one environment. It
// never applies. `local` and `ci` own no cloud resources: their plan runs offline in a new temporary
// directory with no credentials or backend, and must stay empty. Any other environment is a world's
// (`--world`): it plans the full configuration a completed deploy owns against the environment's R2
// state, with the same checks
// the deploy makes first: no held state lock and no owned resource that state lost track of.
// `planWorldOffline` plans a world's environment the same offline way, from no state (plan mode of
// `pnpm world:deploy`). Only
// resource addresses, actions and a digest of the change set are printed; saved plans hold sensitive
// values and are removed with their temporary directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskedOutput } from "./check-secrets.mjs";
import {
  assertNoUnrecordedDuplicates,
  deployScope,
  hasAlternate,
  hostedTofuEnv,
  ownedInventory,
  roleConnections,
  scopeVars,
  servingWorker,
  slotConfig,
  stateStoreFor,
  stateWorkspace,
  verifyPlan,
} from "./ci/deployment-authority.mjs";
import { digest, root } from "./ci/evidence.mjs";
import { assertRoutingMetadata } from "./ci/routing-metadata.mjs";
import { assertUnlocked } from "./ci/state-store.mjs";
import { isolatedTofu, offline } from "./lib/opentofu.mjs";
import { withProviderIpc } from "./provider-ipc.mjs";
import { readWorld, readWorldEnvironment, reservedEnvironments } from "./world/repository.mjs";

export const zeroResource = (target) => reservedEnvironments.includes(target);
const usage =
  "usage: pnpm infra:plan <environment> [--world <dir>]; any environment but local and ci needs --world";

// A hosted environment's configuration, read from the world that declares it.
async function hostedConfig(target, world) {
  assert(world, `${target} is a world's environment; ${usage}`);
  return (await readWorldEnvironment(world, target)).config;
}

// Hosted runs withhold OpenTofu's output, as the deploy does.
// Asynchronous, so a caller's other work (the cloud suite's runtime checks) runs while it waits.
async function tofu(args, { input, ...options }, withhold) {
  const result = await new Promise((resolve, reject) => {
    const stdin = input === undefined ? "ignore" : "pipe";
    const child = spawn("tofu", args, { ...options, stdio: [stdin, "pipe", "pipe"] });
    if (input !== undefined) child.stdin.end(input);
    const stdout = [];
    const stderr = [];
    let size = 0;
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) child.kill();
      else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (status) =>
      resolve({
        status,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });
  if (result.status !== 0) {
    if (!withhold && result.stderr) maskedOutput().error(result.stderr.trimEnd());
    throw new Error(
      `tofu ${args[0]} failed (${result.status})${withhold ? ` in ${options.cwd}; sensitive output withheld` : ""}`,
    );
  }
  return result.stdout;
}

// Addresses and actions only, sorted, so two plans of unchanged infrastructure compare equal.
export function summarizePlan(target, proposed) {
  const changes = (proposed.resource_changes ?? [])
    .map(({ address, change }) => ({ address, actions: change.actions }))
    .sort((a, b) => a.address.localeCompare(b.address));
  const counted = (module) =>
    (module?.resources?.length ?? 0) +
    (module?.child_modules ?? []).reduce((sum, child) => sum + counted(child), 0);
  return {
    environment: target,
    resources: counted(proposed.planned_values?.root_module),
    pending: changes.filter(({ actions }) => !actions.every((action) => action === "no-op")),
    changeDigest: digest(JSON.stringify(changes)),
  };
}

// Prepares one OpenTofu working directory for the target, then hands `operation` a `plan()` that
// makes one more saved plan in it and returns its summary.
export async function withEnvironmentPlans(target, operation, world) {
  assert(typeof target === "string", usage);
  if (zeroResource(target)) return zeroResourcePlans(target, operation);
  const config = await hostedConfig(target, world);
  return hostedPlans(deployScope(world, target), config, operation);
}

// A new temporary copy of `infra/` with no credentials or backend, holding `environments` (a
// world's, `[{name, config}]`) beside local and ci, initialised; `operation` gets its options
// (`options(network, extra)`) and directory.
async function withOfflineWorkspace(environments, operation) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "clockgrove-plan-"));
  try {
    const { env, mirror } = await isolatedTofu(root, temporary, { shareProviders: true });
    await cp(path.join(root, "infra"), path.join(temporary, "infra"), {
      recursive: true,
      filter: (source) =>
        ![".terraform", "node_modules"].includes(path.basename(source)) &&
        !/\.tfstate|\.tfplan/u.test(source),
    });
    for (const { name, config } of environments)
      await writeFile(
        path.join(temporary, `infra/environments/${name}.json`),
        JSON.stringify(config),
      );
    const work = path.join(temporary, "infra/opentofu");
    return await withProviderIpc(work, async (ipc) => {
      const options = (network, extra = {}) => ({
        cwd: work,
        env: { ...env, ...(network ? {} : offline), TMPDIR: ipc, ...extra },
      });
      // From the mirror this runs offline; otherwise it is the sole network phase. A warm shared
      // cache links the providers rather than unpacking them.
      const init = () =>
        tofu(
          ["init", "-backend=false", "-input=false", "-lockfile=readonly", "-no-color"],
          options(!mirror),
        );
      // OpenTofu doesn't retry a provider download whose connection drops halfway.
      await (mirror ? init() : init().catch(init).catch(init));
      return operation(options, temporary);
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function zeroResourcePlans(target, operation) {
  return withOfflineWorkspace([], async (options, temporary) => {
    let count = 0;
    return operation(async () => {
      const plan = path.join(temporary, `${target}-${++count}.tfplan`);
      // The Neon provider refuses to configure without a token even when it owns nothing. This
      // placeholder is never sent: the plan has no resources and runs with HTTP refused.
      await tofu(
        [
          "plan",
          "-input=false",
          "-lock=false",
          "-no-color",
          `-var=environment=${target}`,
          `-state=${path.join(temporary, `${target}.tfstate`)}`,
          `-out=${plan}`,
        ],
        options(false, { NEON_TOKEN: "unused" }),
      );
      const summary = summarizePlan(
        target,
        JSON.parse(await tofu(["show", "-json", plan], options(false))),
      );
      assert.equal(summary.resources, 0, `${target} must own no cloud resources`);
      return summary;
    });
  });
}

// The stage variables of a completed deploy: every stage's resources.
export const completedDeployVars = [
  "-var=activation_stage=routing",
  "-var=preserve_bindings=true",
  "-var=preserve_public_activation=true",
];

// Both providers refuse to configure without a token; this one is never sent (HTTP is refused).
const unsentToken = "unused";

/**
 * Plans a world's environment offline, in a new temporary workspace holding only its configuration:
 * no credentials, backend or HTTP, and no refresh, so placeholder tokens are never sent. `vars` are
 * the stage variables (a completed deploy's by default); `state` is a state file to plan from, a
 * new empty one by default, read and never written. Returns OpenTofu's plan (`tofu show -json`).
 * @param {{ scope: { world: string, environment: string }, config: object, vars?: string[], state?: string }} options
 * @returns {Promise<any>}
 */
export async function planWorldOffline({ scope, config, vars = completedDeployVars, state }) {
  const name = scope.environment;
  assert(!zeroResource(name), `${name} is Clockgrove's environment, not a world's`);
  return withOfflineWorkspace([{ name, config }], async (options, temporary) => {
    const plan = path.join(temporary, "world.tfplan");
    await tofu(
      [
        "plan",
        "-input=false",
        "-lock=false",
        "-refresh=false",
        "-no-color",
        ...scopeVars(scope),
        ...vars,
        `-state=${state ?? path.join(temporary, "world.tfstate")}`,
        `-out=${plan}`,
      ],
      options(false, { CLOUDFLARE_API_TOKEN: unsentToken, NEON_TOKEN: unsentToken }),
    );
    return JSON.parse(await tofu(["show", "-json", plan], options(false)));
  });
}

async function hostedPlans(scope, config, operation) {
  const target = scope.environment;
  const env = process.env;
  for (const name of ["CLOUDFLARE_API_TOKEN", "NEON_API_KEY"])
    assert(env[name]?.trim(), `missing ${name}`);
  assertRoutingMetadata(config, target);
  await assertUnlocked(stateStoreFor(scope, config, env), scope);
  const { temporary, work } = await stateWorkspace(scope, config, env);
  try {
    return await withProviderIpc(work, async (ipc) => {
      const options = { cwd: work, env: hostedTofuEnv(env, ipc, work) };
      await tofu(["init", "-input=false", "-lockfile=readonly", "-no-color"], options, true);
      const inventory = ownedInventory(JSON.parse(await tofu(["show", "-json"], options, true)));
      await assertNoUnrecordedDuplicates(config, env, inventory, target);
      let count = 0;
      return operation(async () => {
        const plan = path.join(work, `plan-${++count}.tfplan`);
        // The full configuration of a completed deploy: every stage's resources, so an applied
        // environment plans with no pending change but the deletion of old zone rulesets, the only
        // deletion review allows here.
        await tofu(
          [
            "plan",
            "-input=false",
            "-no-color",
            ...scopeVars(scope),
            ...completedDeployVars,
            `-var=alternate_database=${hasAlternate(inventory)}`,
            `-out=${plan}`,
          ],
          options,
          true,
        );
        const proposed = JSON.parse(await tofu(["show", "-json", plan], options, true));
        verifyPlan(proposed, config, "routing", true);
        return summarizePlan(target, proposed);
      });
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * Hands `operation` the hosted environment's canonical database owner connection
 * (`MIGRATION_DATABASE_URL`), built from its OpenTofu outputs as the deploy builds it. It reads
 * state and never applies; the cloud suite opens it once for its Queue checks.
 * @template T
 * @param {string} target
 * @param {(connectionString: string) => Promise<T>} operation
 * @param {Awaited<ReturnType<typeof import("./world/repository.mjs").readWorld>>} world
 * @returns {Promise<T>}
 */
export async function withEnvironmentDatabase(target, operation, world) {
  assert(!zeroResource(target), `no owned database in environment ${target}`);
  const config = await hostedConfig(target, world);
  const env = process.env;
  for (const name of ["CLOUDFLARE_API_TOKEN", "NEON_API_KEY"])
    assert(env[name]?.trim(), `missing ${name}`);
  const { temporary, work } = await stateWorkspace(deployScope(world, target), config, env);
  try {
    return await withProviderIpc(work, async (ipc) => {
      const options = { cwd: work, env: hostedTofuEnv(env, ipc, work) };
      await tofu(["init", "-input=false", "-lockfile=readonly", "-no-color"], options, true);
      const credentials = JSON.parse(
        await tofu(["output", "-json", "database_credentials"], options, true),
      );
      const inventory = ownedInventory(JSON.parse(await tofu(["show", "-json"], options, true)));
      const { slot } = await servingWorker(config, env.CLOUDFLARE_API_TOKEN, inventory);
      const active = slotConfig(config, deployScope(world, target), slot);
      const owner = new URL(roleConnections(credentials, config).MIGRATION_DATABASE_URL);
      owner.pathname = active.resources.database.database;
      return operation(owner.toString());
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [target, ...rest] = process.argv.slice(2);
  const output = maskedOutput();
  try {
    let world;
    if (rest.length > 0) {
      assert(rest.length === 2 && rest[0] === "--world" && rest[1], usage);
      world = await readWorld(rest[1]);
    }
    const summary = await withEnvironmentPlans(target, (plan) => plan(), world);
    output.log(JSON.stringify(summary, null, 2));
    output.log(
      `${target}: ${summary.resources} planned resources, ${summary.pending.length} pending changes; nothing applied`,
    );
  } catch (error) {
    output.fail(`infra:plan ${target ?? "<environment>"}`, error);
  }
}
