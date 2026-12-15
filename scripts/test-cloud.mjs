// `pnpm test:cloud [environment] [--world <dir>]`: the cloud suite (tests/cloud) against one
// environment, staging by default. On `local` and `ci` it proves the zero-resource plan; any other
// environment is a world's (`--world`, passed to the suite as CLOCKGROVE_CLOUD_WORLD), and the suite
// also probes its deployed runtime. `--world` on `local` or `ci` adds the world's account-free cloud
// check of each of its environments. It needs what `pnpm infra:plan <environment>` needs.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { maskedOutput } from "./check-secrets.mjs";
import { root } from "./ci/evidence.mjs";
import { reservedEnvironments } from "./world/repository.mjs";

const usage = "usage: pnpm test:cloud [environment] [--world <dir>]";
const refuse = (message) => {
  maskedOutput().error(`test:cloud: ${message}`);
  process.exit(1);
};
const args = process.argv.slice(2);
const at = args.indexOf("--world");
const world = at >= 0 ? args[at + 1] : undefined;
if (at >= 0 && !world) refuse(usage);
const rest = at >= 0 ? args.toSpliced(at, 2) : args;
if (rest.length > 1) refuse(usage);
const target = rest[0] ?? "staging";
if (!reservedEnvironments.includes(target) && !world)
  refuse(`${target} is a world's environment; ${usage}`);
const result = spawnSync(
  path.join(root, "node_modules/.bin/vitest"),
  ["run", "--config", "vitest.workspace.ts", "--project", "cloud"],
  {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      CLOCKGROVE_CLOUD_ENVIRONMENT: target,
      ...(world ? { CLOCKGROVE_CLOUD_WORLD: path.resolve(world) } : {}),
    },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
