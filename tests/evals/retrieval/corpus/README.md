# Fixed retrieval corpus

All people, entities, documents and queries are synthetic. `corpus.json` contains
the records, queries, relevant items and forbidden items. `sha256.txt` pins its
exact bytes. The native journey binds the labels to persisted record IDs and
drives Talk, context inspection and keyed reassembly against PostgreSQL.

Run `pnpm eval:memory --suite retrieval` on the native runtime toolchain.
The report goes to `.qualification/memory-retrieval.json`. Use `--out <file>`
to select another destination. The report records the corpus hash, index version
and Git commit. `baseline.json` is the first successful report for the frozen corpus.

Precision@k is micro-averaged over the returned corpus items in prompt order,
up to each query's k. Recall@k uses the full relevant set. The broad snack-dish question has five relevant records describing the dish,
its food, or the keeper’s meal. It measures the first four delivered items. No
corpus item states how many acorns there are. A session summary returned on that turn counts as a
false positive. Quality thresholds await baseline review.

The leakage check covers every manifest decision, including ranked and excluded
items outside the top k. An unavailable search fails the evaluation. A completed
search with no matches is scored normally. Any forbidden item fails the run. Cross-tenant and
cross-world documents reuse the keeper's actor name. The `public` examples are
published space and world sources available to authorized members. The current
ingestion contract stores these with `conversation` privacy. The operator item
and private relationship projection are forbidden on this participant route.
Relationship retrieval has no source writer. An empty metric denominator is
reported as `null`.

A successful evaluation requires Vitest receipts for the fixture launcher and
the named native retrieval case. The runtime journey is registered in tier 2. Nightly Qualification must run the
full command and retain the generated report.
