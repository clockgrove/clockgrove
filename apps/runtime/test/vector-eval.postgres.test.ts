// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6.5
// test-claim: Measures fixed vector recall, SQL latency and projection size, with an explicit
//   temporary HNSW comparison flag
import { readFileSync, writeFileSync } from "node:fs";
import { ScriptedEmbeddingAdapter } from "@clockgrove/model-gateway";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript evaluation has no declaration file.
import { evaluateVector } from "../../../scripts/vector-eval.mjs";

it("measures the fixed vector corpus through authorized PostgreSQL search", async () => {
  const corpus = JSON.parse(
    readFileSync(new URL("../../../tests/evals/vector/corpus.json", import.meta.url), "utf8"),
  ) as {
    items: { text: string; coordinate: number }[];
    queries: { text: string; coordinate: number }[];
  };
  const adapter = new ScriptedEmbeddingAdapter("scripted/vector-corpus-v1", (text) => {
    const label = [...corpus.items, ...corpus.queries].find((row) => row.text === text);
    if (!label) throw new Error("unlabelled vector fixture input");
    return Array.from({ length: 1536 }, (_, index) => Number(index === label.coordinate));
  });
  const report = await evaluateVector(
    (text: string) => adapter.embed({ text, signal: new AbortController().signal }),
    { hnsw: process.env.CLOCKGROVE_VECTOR_HNSW === "1" },
  );
  expect(report.metrics.lexical.recallAtK).toBe(1 / 4);
  expect(report.metrics.lexicalVector.recallAtK).toBe(1);
  expect(
    report.queries.map((q: { lexicalVector: { returned: string[] } }) => q.lexicalVector.returned),
  ).toEqual([["belief-x"], ["episode-x"], ["memory-x-branch"], ["episode-x"]]);
  expect(report.costPer1000Items.value).toBe(0);
  expect(report.indexSize.embeddingTableBytes).toBeGreaterThan(0);
  expect(report.indexSize.embeddingIndexBytes).toBeGreaterThan(0);
  for (const mode of ["lexical", "lexicalVector"]) {
    expect(report.metrics[mode].latencyMs.samples).toBe(20);
    expect(report.metrics[mode].latencyMs.p95).toBeGreaterThan(0);
  }
  if (report.hnswEnabled)
    expect(
      report.queries.map(
        (query: { hnsw: { recallAgainstExact: number } }) => query.hnsw.recallAgainstExact,
      ),
    ).toEqual([1, 1, 1, 1]);
  const output = process.env.CLOCKGROVE_VECTOR_REPORT;
  if (output) writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
}, 60_000);
