// `pnpm world:deploy --world <dir> --environment <name> --plan`: deploys a developer's world
// repository (a world pack, its `deploy/` environments and a `CLOCKGROVE_COMMIT` pin) through
// Clockgrove's deploy tooling. With `--plan` it resolves the pin against this checkout, reads the
// world's environment, builds the candidate worker and plans Clockgrove's no-account provision
// (`infra:plan ci`), then reports on stdout what would be served where; nothing is applied and no
// account is needed. Secret values and environment contents are never printed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { digest, fileInventory, root } from "./ci/evidence.mjs";
import { withEnvironmentPlans } from "./infra-plan.mjs";
import { readWorld, readWorldEnvironment } from "./world/repository.mjs";

const usage = "usage: pnpm world:deploy --world <dir> --environment <name> --plan";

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
  if (!options.plan)
    throw new Error(
      "deploying through this entry point lands in the next part of #402; pass --plan for now",
    );
  return options;
}

async function buildDigest() {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "clockgrove-world-build-"));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(root, "scripts/ci/build.mjs"), temporary],
      { cwd: root, stdio: ["ignore", process.stderr, process.stderr] },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`candidate build failed (${result.status})`);
    return digest(JSON.stringify(await fileInventory(temporary)));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function planWorldDeploy({ world: directory, environment }) {
  const world = await readWorld(directory);
  const { config } = await readWorldEnvironment(world, environment);
  const build = await buildDigest();
  const plan = await withEnvironmentPlans("ci", (next) => next());
  return {
    world: { id: world.id, packVersion: world.packVersion },
    clockgroveCommit: world.clockgroveCommit,
    environment,
    servedAt: `https://${config.domains.runtime}`,
    buildDigest: build,
    plan,
    applied: false,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const options = parse(process.argv.slice(2));
    const report = await planWorldDeploy(options);
    console.log(JSON.stringify(report, null, 2));
    console.error(
      `${report.world.id}@${report.world.packVersion} (${report.environment}) would be served at ${report.servedAt}; nothing applied`,
    );
  } catch (error) {
    const message =
      error instanceof assert.AssertionError ? error.message.split("\n")[0] : error.message;
    // A schema refusal carries the offending fields' paths, never their values; keep it one line.
    console.error(`world:deploy: ${message.replace(/\s*\n\s*/g, " ")}`);
    process.exitCode = 1;
  }
}
