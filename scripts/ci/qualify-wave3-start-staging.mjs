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
    return { workflow: "hosted only" };
  }
  const candidate = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  assert.match(candidate, /^[a-f0-9]{40}$/u);
  const result = await stagingRuntime(
    "/v1/runtime/qualification/wave3/deployment/start",
    candidate,
  );
  const { nonce, version } = result;
  assert.match(nonce, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
  assert(typeof version === "string" && version.trim() && version.trim() !== "hosted only");
  assert.deepEqual(result, { candidate, nonce, version, workflow: "waiting" });
  return result;
}

try {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out);
  const report = await qualify();
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, "wave3-start.json"), `${JSON.stringify(report)}\n`, {
    flag: "wx",
  });
  console.log(`Wave 3 staging deployment checkpoint: ${report.workflow}`);
} catch {
  console.error("Wave 3 deployment checkpoint failed");
  process.exitCode = 1;
}
