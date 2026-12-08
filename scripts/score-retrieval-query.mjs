import assert from "node:assert/strict";

/** Score every exposed candidate for leakage and the delivered first k for relevance. */
export function scoreRetrievalQuery(query, observed) {
  assert.ok(
    !observed.entries.some((entry) => entry.rule === "retrieval_unavailable"),
    `retrieval unavailable for query ${query.id}`,
  );
  const reverse = new Map(Object.entries(observed.bindings).map(([id, source]) => [source, id]));
  const isRetrieval = (entry) =>
    ["belief", "episode", "source"].includes(entry.source) ||
    (entry.source === "document" && entry.scope === "session");
  const leaked = observed.entries.filter(
    (entry) =>
      query.forbidden.includes(reverse.get(entry.sourceId)) ||
      (isRetrieval(entry) && !reverse.has(entry.sourceId)),
  );
  // Manifests group memories by scope. The prompt order records their delivered rank.
  const returned = observed.entries
    .filter((entry) => entry.decision === "included" && reverse.has(entry.sourceId))
    .sort((left, right) => left.promptOrder - right.promptOrder)
    .slice(0, query.k)
    .map((entry) => reverse.get(entry.sourceId));
  return { returned, leaks: leaked };
}

export const RETRIEVAL_JOURNEY = "apps/runtime/test/memory-eval.journey.postgres.test.ts";
export const RETRIEVAL_LAUNCHER = "owns provider, PostgreSQL and workerd";
export const RETRIEVAL_NATIVE =
  "measures fixed retrieval quality and zero leakage through real native turns";

/** Bind the passing assertion to its suite. Parent and child run separate Vitest processes. */
export function requireRetrievalCase(report, name) {
  const suite = report.testResults.find((file) => file.name.endsWith(`/${RETRIEVAL_JOURNEY}`));
  const result = suite?.assertionResults.find((test) => test.fullName === name);
  assert.ok(
    report.success && result?.status === "passed",
    `missing passing native retrieval evidence: ${name}`,
  );
  return { file: RETRIEVAL_JOURNEY, fullName: result.fullName, status: result.status };
}
