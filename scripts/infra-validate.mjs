import "./feature-lists.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkInfrastructure } from "../infra/check-configuration.mjs";
import { maskedOutput } from "./check-secrets.mjs";
import { deploymentRoleKeys } from "./ci/deployment-authority.mjs";
import { isShallowCheckout, releaseCommit } from "./database/verify-releases.mjs";
import { isolatedTofu, offline } from "./lib/opentofu.mjs";
import { withProviderIpc } from "./provider-ipc.mjs";
import {
  readWorld,
  readWorldEnvironment,
  reservedEnvironments,
  worldEnvironments,
} from "./world/repository.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
}
// `pnpm infra:validate [--world <dir>]`: the world whose hosted environments are validated beside
// Clockgrove's local and ci; by default the fixture world, Clockgrove's own.
// A failure prints its stack, the diff of an assertion included, through the masked exit point
// (scripts/check-secrets.mjs): the values compared are the checkout's and the world's own files.
const output = maskedOutput();
try {
  const args = process.argv.slice(2);
  const at = args.indexOf("--world");
  assert(
    args.length === 0 || (at === 0 && args.length === 2),
    "usage: pnpm infra:validate [--world <dir>]",
  );
  const worldDirectory = at === 0 ? path.resolve(args[1]) : path.join(root, "worlds/fixture");
  await checkInfrastructure(root, worldDirectory);
  run(path.join(root, "node_modules/.bin/tsc"), ["--project", "infra/tsconfig.json"]);
  // Both upgrade journeys need main's history. Resolve the older starting point used by
  // schema-upgrade.postgres in shallow CI before either worker can contend for shallow.lock
  // or block on Git while its database subprocesses have deadlines running.
  if (isShallowCheckout()) releaseCommit(3);
  run(path.join(root, "node_modules/.bin/vitest"), [
    "run",
    "--config",
    "vitest.workspace.ts",
    "--project",
    "infra",
  ]);
  const world = await readWorld(worldDirectory);
  const hosted = await Promise.all(
    (await worldEnvironments(world)).map((name) => readWorldEnvironment(world, name)),
  );
  let mirror;
  const temporary = await mkdtemp(path.join(os.tmpdir(), "clockgrove-infra-"));
  try {
    const { env, mirror: used } = await isolatedTofu(root, temporary);
    mirror = used;
    const version = spawnSync("tofu", ["version", "-json"], { env, encoding: "utf8" });
    if (version.status !== 0 || JSON.parse(version.stdout).terraform_version !== "1.13.1")
      throw new Error("OpenTofu 1.13.1 is required on PATH");
    await cp(path.join(root, "infra"), path.join(temporary, "infra"), {
      recursive: true,
      filter: (source) =>
        ![".terraform", "node_modules"].includes(path.basename(source)) &&
        !/\.tfstate|\.tfplan/u.test(source),
    });
    // OpenTofu reads a world's environment beside local and ci, as the deploy and infra:plan give it.
    for (const { name, config } of hosted)
      await writeFile(
        path.join(temporary, `infra/environments/${name}.json`),
        JSON.stringify(config),
      );
    const offlineEnv = { ...env, ...offline };
    const tofuDirectory = path.join(temporary, "infra/opentofu");
    await withProviderIpc(tofuDirectory, async (ipc) => {
      const providerEnv = { ...(mirror ? offlineEnv : env), TMPDIR: ipc };
      const providerOptions = { cwd: tofuDirectory, env: providerEnv };
      run("tofu", [`-chdir=${tofuDirectory}`, "fmt", "-check", "-recursive"], providerOptions);
      // Always installs into a new, empty TF_DATA_DIR, including in a fresh checkout. From the mirror
      // this runs offline; otherwise it is the sole network phase: registry metadata, signatures and
      // provider releases.
      run(
        "tofu",
        [
          `-chdir=${tofuDirectory}`,
          "init",
          "-backend=false",
          "-input=false",
          "-lockfile=readonly",
          "-no-color",
        ],
        providerOptions,
      );
      // Validate performs schema/type checking, never plan, refresh or provider Configure.
      run("tofu", [`-chdir=${tofuDirectory}`, "validate", "-no-color"], {
        cwd: tofuDirectory,
        env: { ...offlineEnv, TMPDIR: ipc },
      });
      // Each hosted environment's database roles, evaluated by OpenTofu from its manifest with no
      // state and HTTP refused.
      for (const { name: environment, config: manifest } of hosted) {
        const result = spawnSync(
          "tofu",
          [
            "console",
            "-no-color",
            `-var=environment=${environment}`,
            `-state=${path.join(temporary, "console.tfstate")}`,
          ],
          {
            cwd: tofuDirectory,
            env: { ...offlineEnv, TMPDIR: ipc },
            input: "jsonencode(local.api_roles)\njsonencode(local.restricted_roles)\n",
            encoding: "utf8",
          },
        );
        if (result.status !== 0) throw new Error(`tofu console failed (${result.status})`);
        const [apiRoles, restrictedRoles] = result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(JSON.parse(line)));
        // Only the migration role is a Neon API role (a neon_superuser member); the deploy's role SQL
        // creates exactly the others, from the passwords OpenTofu generates for them.
        const { migrations, ...restricted } = manifest.resources.database.roles;
        assert.deepEqual(apiRoles, { migrations }, `${environment} Neon API roles`);
        assert.deepEqual(restrictedRoles, restricted, `${environment} SQL-created roles`);
        assert.deepEqual(Object.keys(restricted).sort(), [...deploymentRoleKeys(manifest)].sort());
        output.log(`${environment}: database roles`);
      }
    });
    // A world's Wrangler file lives in the world, so its dry run builds Clockgrove's Worker entry.
    const wranglerFiles = [
      ...reservedEnvironments.map((name) => [name, path.join(root, `infra/wrangler/${name}.json`)]),
      ...(await Promise.all(
        hosted.map(async ({ name, wrangler }) => {
          const { $schema: _schema, ...config } = wrangler;
          const file = path.join(temporary, `wrangler-${name}.json`);
          await writeFile(
            file,
            JSON.stringify({
              ...config,
              main: path.join(root, "apps/runtime/src/cloudflare-entry.ts"),
            }),
          );
          return [name, file];
        }),
      )),
    ];
    for (const [environment, config] of wranglerFiles) {
      run(
        path.join(root, "node_modules/.bin/wrangler"),
        [
          "deploy",
          "--dry-run",
          "--config",
          config,
          "--outdir",
          path.join(temporary, `worker-${environment}`),
        ],
        { env: offlineEnv },
      );
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  output.log(
    `infrastructure validated with lock-file-verified providers from ${mirror ?? "the public registry"}; no resources created`,
  );
} catch (error) {
  output.error(error?.stack ?? error);
  process.exitCode = 1;
}
