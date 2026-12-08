import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const CONSOLIDATION_FILE = "apps/runtime/test/consolidation.postgres.test.ts";
export const CONSOLIDATION_CASE =
  "scores fixed contradictory testimony through recorded PostgreSQL summary generation";

/** Literal labelled propositions: an intentionally conservative fixed-corpus judge, not an LLM. */
export function scoreConsolidation(corpus, observation) {
  const sentences = observation.sentences;
  const supported = sentences.filter((sentence) =>
    corpus.expected.some(
      (expected) =>
        expected.text === sentence.text &&
        sentence.cites.length === expected.cites.length &&
        expected.cites.every((cite) => sentence.cites.includes(cite)),
    ),
  );
  const missing = corpus.expected.filter(
    (expected) => !supported.some((sentence) => sentence.text === expected.text),
  );
  const covered = new Set(supported.flatMap((sentence) => sentence.cites));
  const required = new Set(corpus.expected.flatMap((sentence) => sentence.cites));
  const droppedContradictions = corpus.contradictions.filter((pair) =>
    pair.some((cite) => !covered.has(cite)),
  );
  const faithfulness = sentences.length
    ? supported.length / (sentences.length + missing.length)
    : 0;
  const citationCoverage = [...required].filter((cite) => covered.has(cite)).length / required.size;
  return {
    faithfulness,
    citationCoverage,
    missingPropositions: missing,
    unsupportedSentences: sentences.filter((sentence) => !supported.includes(sentence)),
    droppedContradictions,
    passed:
      faithfulness === 1 &&
      citationCoverage === 1 &&
      missing.length === 0 &&
      droppedContradictions.length === 0,
  };
}

export function evaluateConsolidation(args) {
  assert.ok(
    args.length === 2 || (args.length === 4 && args[2] === "--out"),
    "usage: pnpm eval:memory --suite consolidation [--out file]",
  );
  const root = path.resolve(import.meta.dirname, "..");
  const corpusPath = path.join(root, "tests/evals/consolidation/corpus");
  const bytes = readFileSync(path.join(corpusPath, "corpus.json"));
  const corpusHash = createHash("sha256").update(bytes).digest("hex");
  assert.equal(corpusHash, readFileSync(path.join(corpusPath, "sha256.txt"), "utf8").trim());
  const corpus = JSON.parse(bytes);
  const scratch = mkdtempSync(path.join(tmpdir(), "clockgrove-consolidation-"));
  const output = path.resolve(
    args[3] ?? path.join(root, ".qualification/memory-consolidation.json"),
  );
  const report = {
    formatVersion: 1,
    suite: "consolidation",
    corpusHash,
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    provider: "scripted fixture through production summary gateway and PostgreSQL adoption",
    passed: false,
    metrics: null,
    cases: [],
  };
  try {
    const observationsFile = path.join(scratch, "observations.json");
    const vitestFile = path.join(scratch, "vitest.json");
    const result = spawnSync(
      "pnpm",
      [
        "run",
        "test:runtime",
        CONSOLIDATION_FILE,
        "--testNamePattern",
        CONSOLIDATION_CASE,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${vitestFile}`,
      ],
      {
        cwd: root,
        stdio: "inherit",
        // Same outer evaluation deadline as retrieval; the caller retains its 600-second limit.
        timeout: 540_000,
        env: { ...process.env, CLOCKGROVE_CONSOLIDATION_OBSERVATIONS: observationsFile },
      },
    );
    report.exitStatus = result.status;
    const observed = JSON.parse(readFileSync(observationsFile, "utf8"));
    assert.equal(observed.id, corpus.id, "the fixed corpus must produce one recorded observation");
    report.metrics = scoreConsolidation(corpus, observed);
    report.observation = observed;
    const vitest = JSON.parse(readFileSync(vitestFile, "utf8"));
    const suite = vitest.testResults.find((file) => file.name.endsWith(`/${CONSOLIDATION_FILE}`));
    const fullName = `consolidation jobs over PostgreSQL ${CONSOLIDATION_CASE}`;
    const assertion = suite?.assertionResults.find((test) => test.fullName === fullName);
    assert.ok(
      vitest.success && assertion?.status === "passed",
      "missing passing PostgreSQL consolidation evidence",
    );
    assert.equal(result.status, 0, "real consolidation evaluation failed");
    report.cases = [
      { file: CONSOLIDATION_FILE, fullName: assertion.fullName, status: assertion.status },
    ];
    report.passed = report.metrics.passed;
  } catch (error) {
    report.error = error.message;
  } finally {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ ...report, output }, null, 2));
    rmSync(scratch, { recursive: true, force: true });
  }
  assert.ok(
    report.passed,
    "consolidation requires faithful propositions, full citation coverage and both contradictory accounts",
  );
}
