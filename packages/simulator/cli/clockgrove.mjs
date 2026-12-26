#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args[0] === "pack" && args[1] === "make") {
  // Living checks belong to the toolchain. Forward the whole invocation so it
  // owns argument parsing, the result envelope and the exit status.
  const hooks = new URL("./typescript-hooks.mjs", import.meta.url);
  const cli = new URL("../../world-toolchain/src/clockgrove.mjs", import.meta.url);
  const result = spawnSync(
    process.execPath,
    ["--import", hooks.href, fileURLToPath(cli), ...args],
    {
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  process.exitCode = result.status ?? 1;
} else {
  await import("./typescript-hooks.mjs");
  const { main } = await import("./main.ts");
  process.exitCode = await main(args);
}
