import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { root } from "./evidence.mjs";
import { stagingRuntime } from "./staging-runtime.mjs";

async function qualify() {
  const env = process.env;
  if (env.CLOCKGROVE_CLOUD_ENVIRONMENT === undefined) {
    execFileSync(
      "pnpm",
      ["test:runtime", "apps/runtime/test/qualification.journey.postgres.test.ts"],
      {
        cwd: root,
        stdio: "inherit",
      },
    );
    return { r2: "hosted only" };
  }
  const result = await stagingRuntime("/v1/runtime/qualification/wave2");
  assert.deepEqual(result, { byteLength: 131073, verified: true, corruption: "hash" });
  return { r2: "passed", ...result };
}

try {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out);
  const report = await qualify();
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, "wave2.json"), `${JSON.stringify(report)}\n`, { flag: "wx" });
  console.log(`Wave 2 staging R2 qualification: ${report.r2}`);
} catch {
  console.error("Wave 2 R2 qualification failed");
  process.exitCode = 1;
}
