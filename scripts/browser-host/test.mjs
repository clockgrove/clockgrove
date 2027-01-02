import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { buildBrowserHost, root } from "./build.mjs";

await buildBrowserHost();
const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
const run = spawnSync(
  process.execPath,
  [cli, "test", "--config=tests/browser-host/playwright.config.mjs", ...process.argv.slice(2)],
  {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
