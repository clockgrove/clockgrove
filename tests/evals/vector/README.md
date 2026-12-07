# Vector evaluation

Run `pnpm eval:memory --suite vector` for the fixed offline baseline. Add `--hnsw`
for the temporary HNSW comparison, or `--out <file>` to retain a report elsewhere.
`pnpm test:vector` runs that comparison, the gateway contract tests and the existing
database attack suite. No database configuration or deployed index changes.

The corpus is synthetic repository-owned data. Its canonical belief and episode
fixture is copied from `tests/database/authorization.sql`; the episode's place is
its source ID so each scripted input is distinct. The three labelled queries each
expect one item at k=1. ScriptedEmbeddingAdapter maps their literal texts to three
orthogonal unit vectors at the issue-decided 1536 dimensions. This checks retrieval
and vector plumbing, and measures no pretrained model's semantic quality. The
SHA-256 file pins the exact corpus bytes. The first successful default report is
`baseline.json`, retained unchanged; machine latency and physical allocation vary.

Both modes preserve the authorized SQL ordering: this foundation enriches lexical
candidates with cosine scores without changing their order. Equal recall is an
observed result. Production ranking and expanded semantic candidate discovery are
separate integration work. Forbidden sibling, post-fork-cut, hearsay and foreign
actor/world/tenant items remain outside the exact returned identity set.

Latency is database elapsed time for candidate retrieval, including its function
execution, measured by PostgreSQL clock_timestamp, excluding connection startup
and embedding generation. Each mode gets one warm-up and five measured calls per
query (decision: a small repeatable smoke corpus, not a scale qualification).
Reports give p50 and p95 over those 15 calls. Cost per 1,000 items is zero USD for
the explicit scripted route; host/storage costs and provider prices are not
estimated. Index size reports the actual embedding relation and its indexes.

HNSW is never built by default. With `--hnsw`, a temporary relation copies only the
three already-authorized identities from the embedding projection, builds its
index, and records its size and recall against exact cosine search over that same
relation. EXPLAIN must name the temporary HNSW index for the approximate query;
the exact comparator adds zero to distance to prevent index ordering. Every
comparison rolls back, and the entire database is disposable. Three items cannot
justify adopting approximate search at deployment scale.

Design checklist: authority uses the existing world system writer and participant
reader; retention is limited to the disposable fixture; attribution stays with
those stable principals; there is no production hot-path change; expected labels
and orthogonal cosine values are literal, independent of SQL; model/dimension
come from issue #550, and repeat count/k are explicit corpus smoke-test decisions.
