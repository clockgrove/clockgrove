import assert from "node:assert/strict";
import { test } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { runProof, wave8Commands } from "../../scripts/ci/qualify-wave8.mjs";

test("Wave 8 registers the local proofs and runs the full soak and simulator conformance", () => {
  assert.equal(pkg.scripts["qualify:wave8:local"], "node scripts/ci/qualify-wave8.mjs");
  const commands = wave8Commands("evidence");
  assert.deepEqual(Object.values(commands), [
    ["pnpm", "test:scenarios"],
    ["pnpm", "test:lifecycle"],
    ["pnpm", "test:social"],
    ["pnpm", "test:ecology"],
    ["pnpm", "test:summaries"],
    ["pnpm", "test:conversations"],
    ["pnpm", "test:e2e:north-star"],
    ["pnpm", "test:soak", "evidence/soak"],
    ["pnpm", "test:a11y"],
    ["pnpm", "eval:product"],
    [
      "pnpm",
      "exec",
      "vitest",
      "run",
      "--root",
      "packages/simulator",
      "--config",
      "vitest.config.ts",
      "test/conformance/conformance.test.ts",
    ],
  ]);
});

test("Wave 8 judges a subprocess by its exit status even when it prints passed", async () => {
  const command = [process.execPath, "-e", "console.log('passed'); process.exitCode = 1"];
  assert.deepEqual(await runProof(command), { command, status: "failed" });
  assert.equal((await runProof([process.execPath, "-e", ""])).status, "passed");
});
