#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Run the living toolchain as a separate executable. Its application dependencies
// cannot load in the headless simulator.
if (
  process.argv[2] === "pack" &&
  ["from-text", "winnability", "winnability-worst-case"].includes(process.argv[3])
) {
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      new URL("./typescript-hooks.mjs", import.meta.url).href,
      fileURLToPath(new URL("../../world-toolchain/src/clockgrove.mjs", import.meta.url)),
      ...process.argv.slice(2),
    ],
    { stdio: "inherit" },
  );
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 70;
} else {
  await import("./typescript-hooks.mjs");
  const { main } = await import("./main.ts");
  process.exitCode = await main(process.argv.slice(2));
}
