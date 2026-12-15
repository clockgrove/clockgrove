// `pnpm test:cloud [environment] [--world <dir>] [-- <vitest filter>...]`: the cloud suite (tests/cloud) against one
// environment, staging by default. On `local` and `ci` it proves the zero-resource plan; any other
// environment is a world's (`--world`, passed to the suite as CLOCKGROVE_CLOUD_WORLD), and the suite
// also probes its deployed runtime. `--world` on `local` or `ci` adds the world's account-free cloud
// check of each of its environments. It needs what `pnpm infra:plan <environment>` needs.
// The suite's output passes through the shared masking (maskSecretValues) before it is printed, a
// failure's message and an assertion's values included, and its verbose reporter names each passing
// check, the world's (its id, pack version and Clockgrove commit) among them.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { maskedOutput, maskSecretValues } from "./check-secrets.mjs";
import { root } from "./ci/evidence.mjs";
import { reservedEnvironments } from "./world/repository.mjs";

const usage = "usage: pnpm test:cloud [environment] [--world <dir>] [-- <vitest filter>...]";
const refuse = (message) => {
  maskedOutput().error(`test:cloud: ${message}`);
  process.exit(1);
};
const argv = process.argv.slice(2);
// After `--`, vitest's own filters (a test file, `-t <name>`), passed through as they are.
const separator = argv.indexOf("--");
const args = separator >= 0 ? argv.slice(0, separator) : argv;
const filters = separator >= 0 ? argv.slice(separator + 1) : [];
const at = args.indexOf("--world");
const world = at >= 0 ? args[at + 1] : undefined;
if (at >= 0 && !world) refuse(usage);
const rest = at >= 0 ? args.toSpliced(at, 2) : args;
if (rest.length > 1) refuse(usage);
const target = rest[0] ?? "staging";
if (!reservedEnvironments.includes(target) && !world)
  refuse(`${target} is a world's environment; ${usage}`);
// One OpenTofu plugin cache for the whole suite, unless the caller names its own: the suite's
// files run at once, and each plan, state read and rate-limit evaluation otherwise unpacks every
// locked provider (hundreds of megabytes) into its own data directory beside the others' builds.
// OpenTofu installs each provider into it once, under its own lock, and links it into every working
// directory only when it matches the lock file's hashes (scripts/lib/opentofu.mjs).
// biome-ignore lint/suspicious/noUndeclaredEnvVars: where providers install from, not what any task outputs
const callerCache = process.env.TF_PLUGIN_CACHE_DIR?.trim();
// Absolute: OpenTofu runs in each working directory.
const pluginCache = callerCache
  ? path.resolve(callerCache)
  : mkdtempSync(path.join(os.tmpdir(), "clockgrove-cloud-providers-"));
if (!callerCache) process.on("exit", () => rmSync(pluginCache, { recursive: true, force: true }));
const child = spawn(
  path.join(root, "node_modules/.bin/vitest"),
  [
    "run",
    "--config",
    "vitest.workspace.ts",
    "--project",
    "cloud",
    "--reporter",
    "verbose",
    ...filters,
  ],
  {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      CLOCKGROVE_CLOUD_ENVIRONMENT: target,
      TF_PLUGIN_CACHE_DIR: pluginCache,
      ...(world ? { CLOCKGROVE_CLOUD_WORLD: path.resolve(world) } : {}),
    },
  },
);

// Whole lines, masked; a private key's lines are held until its END line, so it is matched whole.
function relay(stream, out) {
  let pending = "";
  const flush = (all) => {
    const open = pending.lastIndexOf("-----BEGIN");
    const held = open >= 0 && !pending.includes("-----END", open) ? open : pending.length;
    const end = all ? pending.length : pending.lastIndexOf("\n", held - 1) + 1;
    if (end > 0) out.write(maskSecretValues(pending.slice(0, end), process.env));
    pending = pending.slice(end);
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    pending += chunk;
    flush(false);
  });
  stream.on("end", () => flush(true));
}
relay(child.stdout, process.stdout);
relay(child.stderr, process.stderr);
child.on("error", (error) => refuse(error.message));
child.on("close", (status) => {
  process.exitCode = status ?? 1;
});
