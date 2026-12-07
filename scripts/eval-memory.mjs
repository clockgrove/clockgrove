import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
assert.equal(args[0], "--suite", "usage: pnpm eval:memory --suite retrieval [--out file]");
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
      "apps/runtime/test/memory-eval.journey.postgres.test.ts",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${vitestFile}`,
    ],
    {
      cwd: root,
      stdio: "inherit",
      timeout: 540_000,
      env: { ...process.env, CLOCKGROVE_MEMORY_OBSERVATIONS: observationsFile },
    },
  );
  const vitest = JSON.parse(readFileSync(vitestFile, "utf8"));

  const observations = JSON.parse(readFileSync(observationsFile, "utf8"));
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
    const reverse = new Map(Object.entries(observed.bindings).map(([id, source]) => [source, id]));
    const isRetrieval = (entry) =>
      ["belief", "episode", "source"].includes(entry.source) ||
      (entry.source === "document" && entry.scope === "session");
    const leaked = observed.entries.filter(
      (entry) =>
        query.forbidden.includes(reverse.get(entry.sourceId)) ||
        (isRetrieval(entry) && !reverse.has(entry.sourceId)),
    );
    const returned = observed.entries
      .filter((entry) => entry.decision === "included" && reverse.has(entry.sourceId))
      .sort((a, b) => a.promptOrder - b.promptOrder)
      .slice(0, query.k)
      .map((entry) => reverse.get(entry.sourceId));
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
    return { id: query.id, k: query.k, returned, expected: query.expected, leaks: leaked };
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
    leakageCount: queries.reduce((sum, query) => sum + query.leaks.length, 0),
    queries,
  };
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
  assert.equal(result.status, 0, "real retrieval evaluation failed");
  assert.ok(vitest.success && vitest.numPassedTests > 0, "no passing real-path proof");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
