# Vector evaluation

Run `pnpm eval:memory --suite vector` for the fixed offline baseline. Add `--hnsw`
for the temporary HNSW comparison, or `--out <file>` to retain a report elsewhere.
`pnpm test:vector` runs that comparison, the gateway and database controls, and a native turn through the indexing queue. No database configuration or deployed index changes.

The corpus uses synthetic beliefs and episodes from the database authorization
fixture. Its four queries each label one item at k=1. A ScriptedEmbeddingAdapter
maps their texts to three orthogonal unit vectors under `scripted/vector-corpus-v1` at 1536 dimensions.
The SHA-256 file pins the corpus bytes. `baseline.json` records the default
evaluation. Physical allocation and latency vary by machine.

Both modes start from the same participant-authorized SQL candidates. The evaluation
orders lexical rank and relationship descending. The vector mode then orders exact cosine
descending, retaining the existing stable identity order for ties. In the first three
queries the belief's higher lexical score wins. In the fourth, all lexical and
relationship scores tie and the expected episode's cosine places it first. Lexical
recall is 1/4 and lexical plus vector recall is 2/4. This is an offline comparison;
the production turn integration is tracked separately in #550. The scripted model
measures retrieval behavior, without making a claim about pretrained model quality.

Latency is database elapsed time for candidate retrieval, including its function
execution, measured by PostgreSQL clock_timestamp, excluding connection startup
and embedding generation. Each mode gets one warm-up and five measured calls per
query (decision: a small repeatable smoke corpus, not a scale qualification).
Reports give p50 and p95 over those 20 calls. Cost per 1,000 items is zero USD for
the explicit scripted route; host/storage costs and provider prices are not
estimated. Index size reports the actual embedding relation and its indexes.

With `--hnsw`, the session participant populates a temporary index using the
ordinary candidate authorization function and the projection's full lookup key,
including origin timeline, revision, chunk ordinal and source hash. Two sibling
branches independently revise the same inherited belief at the same revision.
Only the caller's branch enters the comparison. A nonparticipant gets no
candidates in either mode; a query without lexical matches still gets its
nearest authorized candidates on the vector path. EXPLAIN verifies the
approximate query uses HNSW. Its recall compares full item keys (kind, ID,
revision, chunk ordinal, source hash) with an exact cosine sort of those same
authorized rows. All temporary indexes roll back. The small corpus supplies
no basis for deploying an approximate index.

Design checklist: authority uses the existing world system writer and participant
reader; retention is limited to the disposable fixture; attribution stays with
those stable principals; there is no production hot-path change; expected labels
and orthogonal cosine values are literal, independent of SQL; model/dimension
come from issue #550, and repeat count/k are explicit corpus smoke-test decisions.
