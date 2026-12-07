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
