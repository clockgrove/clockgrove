import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export function runVectorSuite(args) {
  let hnsw = false;
  let output = path.resolve(".qualification/memory-vector.json");
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--hnsw") hnsw = true;
    else if (args[index] === "--out") {
      assert.ok(args[index + 1], "--out requires a file");
      output = path.resolve(args[++index]);
    } else throw new Error(`unknown vector option: ${args[index]}`);
  }
  mkdirSync(path.dirname(output), { recursive: true });
  const test = spawnSync(
    "pnpm",
    [
      "run",
      "test:runtime",
      "apps/runtime/test/vector-eval.postgres.test.ts",
      "--maxWorkers=1",
      ...(process.env.CLOCKGROVE_WAVE6_VECTOR_CASES
        ? [
            "--reporter=default",
            "--reporter=json",
            `--outputFile.json=${process.env.CLOCKGROVE_WAVE6_VECTOR_CASES}`,
          ]
        : []),
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        CLOCKGROVE_VECTOR_REPORT: output,
        CLOCKGROVE_VECTOR_HNSW: hnsw ? "1" : "0",
      },
    },
  );
  assert.equal(test.status, 0, "vector evaluation must complete the real PostgreSQL proof");
  console.log(readFileSync(output, "utf8"));
  console.log(`Vector report: ${output}`);
}
