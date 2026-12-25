// `pnpm run qualify:owner-placement:staging --out <directory>`: which way of creating owners brings
// them nearer the database (./owner-placement.mjs), on staging, run by Qualification's dispatch-only
// `hosted` job (docs/runbooks/runtime.md, "Where owners run"). Staging's own route creates each owner,
// `/v1/runtime/qualification/owner-placement/<way>`, for its test owner alone; no world uses them and
// they store nothing. Writes `owner-placement.json` under --out; exits 0 only on an answer.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { compareOwnerPlacement } from "./owner-placement.mjs";
import { stagingRuntime } from "./staging-runtime.mjs";

try {
  const {
    values: { out },
  } = parseArgs({ options: { out: { type: "string" } } });
  assert(out, "--out is required");
  const record = await compareOwnerPlacement({
    probe: (way) => stagingRuntime(`/v1/runtime/qualification/owner-placement/${way}`),
    print: (line) => process.stdout.write(`${line}\n`),
  });
  await mkdir(out, { recursive: true });
  const file = path.join(out, "owner-placement.json");
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  if (record.status !== "passed") process.exitCode = 1;
} catch (error) {
  // Assertion messages here name no secret; anything else is withheld.
  console.error(
    `Owner placement on staging failed${error instanceof assert.AssertionError ? `: ${error.message}` : ""}`,
  );
  process.exitCode = 1;
}
