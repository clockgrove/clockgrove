import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  RETRIEVAL_JOURNEY,
  RETRIEVAL_LAUNCHER,
  RETRIEVAL_NATIVE,
  requireRetrievalCase,
  scoreRetrievalQuery,
} from "./score-retrieval-query.mjs";

const args = process.argv.slice(2);
if (args[0] === "--suite" && args[1] === "learning") {
  const { evaluateLearning } = await import("./eval-learning.mjs");
  evaluateLearning(args);
  process.exit(0);
}
if (args[0] === "--suite" && args[1] === "consolidation") {
  const { evaluateConsolidation } = await import("./eval-consolidation.mjs");
  evaluateConsolidation(args);
  process.exit(0);
}
if (args[0] === "--suite" && args[1] === "vector") {
  const { runVectorSuite } = await import("./vector-memory.mjs");
  runVectorSuite(args.slice(2));
  process.exit(0);
}
assert.equal(
  args[0],
  "--suite",
  "usage: pnpm eval:memory --suite retrieval|consolidation|vector|learning [--out file]",
);
assert.equal(args[1], "retrieval", "unknown memory suite");
assert.ok(args.length === 2 || (args.length === 4 && args[2] === "--out"));
const root = path.resolve(import.meta.dirname, "..");
const corpusPath = path.join(root, "tests/evals/retrieval/corpus");
const bytes = readFileSync(path.join(corpusPath, "corpus.json"));
const corpusHash = createHash("sha256").update(bytes).digest("hex");
assert.equal(corpusHash, readFileSync(path.join(corpusPath, "sha256.txt"), "utf8").trim());
const corpus = JSON.parse(bytes);
const scratch = mkdtempSync(path.join(tmpdir(), "clockgrove-memory-"));
try {
  const observationsFile = path.join(scratch, "observations.json");
  const vitestFile = path.join(scratch, "vitest.json");
  const result = spawnSync(
    "pnpm",
    [
      "run",
      "test:runtime",
      RETRIEVAL_JOURNEY,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${vitestFile}`,
    ],
    {
      cwd: root,
      stdio: "inherit",
      timeout: 540_000,
      env: {
        ...process.env,
        CLOCKGROVE_MEMORY_OBSERVATIONS: observationsFile,
        CLOCKGROVE_WAVE4_CHILD_RESULTS: scratch,
      },
    },
  );
  const vitest = JSON.parse(readFileSync(vitestFile, "utf8"));

  const observations = JSON.parse(readFileSync(observationsFile, "utf8"));
  assert.deepEqual(
    observations.map((row) => row.query),
    corpus.queries.map((query) => query.id),
    "each labelled query must produce exactly one native observation",
  );
  const totals = {};
  const add = (scope, hit, returned, expected) => {
    const count = (totals[scope] ??= { hits: 0, returned: 0, expected: 0 });
    count.hits += hit;
    count.returned += returned;
    count.expected += expected;
  };
  const queries = corpus.queries.map((query) => {
    const observed = observations.find((row) => row.query === query.id);
    assert.ok(observed, `missing query ${query.id}`);
    const { returned, leaks } = scoreRetrievalQuery(query, observed);
    const hits = [...new Set(returned.filter((id) => query.expected.includes(id)))];
    for (const scope of [
      "public",
      "actor-private",
      "relationship-private",
      "session-private",
      "operator",
      "overall",
    ]) {
      const belongs = (id) =>
        scope === "overall" || corpus.items.find((item) => item.id === id).scope === scope;
      add(
        scope,
        hits.filter(belongs).length,
        returned.filter(belongs).length,
        query.expected.filter(belongs).length,
      );
    }
    return { id: query.id, k: query.k, returned, expected: query.expected, leaks };
  });
  const metrics = Object.fromEntries(
    Object.entries(totals).map(([scope, count]) => [
      scope,
      {
        ...count,
        precisionAtK: count.returned ? count.hits / count.returned : null,
        recallAtK: count.expected ? count.hits / count.expected : null,
      },
    ]),
  );
  const report = {
    formatVersion: 1,
    suite: "retrieval",
    corpusHash,
    indexVersion: observations[0].indexVersion,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    metrics,
    cases: [],
    leakageCount: queries.reduce((sum, query) => sum + query.leaks.length, 0),
    queries,
  };
  if (report.leakageCount === 0) {
    assert.equal(result.status, 0, "real retrieval evaluation failed");
    const children = readdirSync(scratch).filter((file) => file.endsWith(".results.json"));
    assert.equal(children.length, 1, "one native child receipt required");
    const child = JSON.parse(readFileSync(path.join(scratch, children[0]), "utf8"));
    report.cases = [
      requireRetrievalCase(vitest, RETRIEVAL_LAUNCHER),
      requireRetrievalCase(child, RETRIEVAL_NATIVE),
    ];
  }
  const output = path.resolve(args[3] ?? path.join(root, ".qualification/memory-retrieval.json"));
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify({ corpusHash, metrics, leakageCount: report.leakageCount, output }, null, 2),
  );
  assert.equal(
    report.leakageCount,
    0,
    "zero leakage required, including excluded and ranked candidates",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
