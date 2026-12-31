import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { launchBrowser } from "../../../templates/game-target/scripts/browser.mjs";

const scratch = await mkdtemp(
  path.join(process.env.TMPDIR ?? tmpdir(), "create-world-test-package-"),
);
try {
  const unavailableCache = path.join(scratch, "unavailable-npm-cache");
  await writeFile(unavailableCache, "not a directory\n");
  // A runner's first Chromium start reads it from a cold disk. Do that here, while packing, so it
  // does not count against a scaffold's time limit. Files that need the browser report its absence.
  const browserStart = launchBrowser(scratch)
    .then((browser) => browser.close())
    .catch((error) => console.warn(`Chromium did not start before the tests: ${error.message}`));
  const packing = promisify(execFile)(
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
  ).finally(() => browserStart);
  const tarball = (await packing).stdout.trim();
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
      "create-clockgrove",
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
