import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = await mkdtemp(
  path.join(process.env.TMPDIR ?? tmpdir(), "create-world-test-package-"),
);
try {
  const unavailableCache = path.join(scratch, "unavailable-npm-cache");
  await writeFile(unavailableCache, "not a directory\n");
  const tarball = execFileSync(
    process.execPath,
    [path.resolve(import.meta.dirname, "../release/pack.mjs"), scratch],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        NPM_CONFIG_CACHE: unavailableCache,
        npm_config_cache: unavailableCache,
      },
    },
  ).trim();
  const env = { ...process.env, NODE_COMPILE_CACHE: path.join(scratch, "node-compile-cache") };
  const npmCache = path.join(scratch, "npm-cache");
  execFileSync(
    "npm",
    [
      "exec",
      "--offline",
      "--yes",
      "--ignore-scripts",
      "--cache",
      npmCache,
      "--package",
      tarball,
      "--",
      "create-clockgrove-world",
      "--help",
    ],
    { cwd: scratch, stdio: "inherit", env },
  );
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  execFileSync("vitest", ["run", "--config", "vitest.config.ts", ...args], {
    stdio: "inherit",
    env: { ...env, SCAFFOLD_TEST_TARBALL: tarball, SCAFFOLD_TEST_NPM_CACHE: npmCache },
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
}
