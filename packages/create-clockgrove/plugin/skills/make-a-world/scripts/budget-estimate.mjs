#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const [command, flag, args, ...extra] = process.argv.slice(2);
assert(
  command && flag === "--args" && args && extra.length === 0,
  "Usage: node <skill>/scripts/budget-estimate.mjs <command> --args <json>",
);
let tool = ["assetgrove"];
try {
  const tools = JSON.parse(
    await readFile(new URL("../references/installed-tools.json", import.meta.url), "utf8"),
  );
  tool = tools.assetgrove;
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const invoke = (argv, env = process.env) => {
  const result = spawnSync(tool[0], [...tool.slice(1), ...argv], { env, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
};
const emit = (result) => {
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
};
const location = invoke(["settings", "path", "--json"]);
if (location.status !== 0) {
  emit(location);
} else {
  const where = JSON.parse(location.stdout);
  const settings = where.exists
    ? JSON.parse(await readFile(where.path, "utf8"))
    : { format: "assetgrove-settings/2" };
  const estimate = ["estimate", command, "--args", args, "--json"];
  if (Object.keys(settings.providers ?? {}).length > 0) {
    emit(invoke(estimate));
  } else {
    const temporary = await mkdtemp(path.join(tmpdir(), "world-budget-"));
    try {
      const config = path.join(temporary, "settings.json");
      await writeFile(
        config,
        JSON.stringify({
          ...settings,
          stateDir: where.stateDir,
          providers: { gateway: { adapter: "vercel-ai-gateway" } },
        }),
      );
      // The disposable route is only for estimate's read-only plan; never execute from it.
      emit(invoke(estimate, { ...process.env, ASSETGROVE_CONFIG: config }));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
