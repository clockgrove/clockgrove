# Fixed retrieval corpus

All people, entities, documents and queries are synthetic. `corpus.json` is the
labelled input; `sha256.txt` hashes its exact bytes. `baseline.json` is the first
successful report for that frozen corpus, not a threshold or a rolling golden.

Each query names its eligible expected items and its unauthorized forbidden items.
Fixture IDs bind to the native world's generated IDs only in the evaluation, so
same-named actors in different tenants and worlds remain distinct. The native
journey seeds the fixture records and drives actual Talk, context inspection and
keyed reassembly against PostgreSQL. The report checks every manifest entry,
including ranked and excluded items, before computing quality from included items.

`public` denotes published space/world sources visible to authorized members,
with the current `conversation` storage privacy. The current contract refuses
`public_scene` ingestion. `relationship-private` is a real private relationship
revision and projection; relationship retrieval source writers are deferred, so
its eligible expected set is empty and recall is null. Both scopes retain the
existing retrieval contract unchanged.

Run `pnpm eval:memory --suite retrieval`; nightly Qualification retains its JSON
report. Quality has no pass threshold until the owner reviews the baseline.
Any unauthorized candidate fails with zero tolerance.

## Reports and execution


Run `pnpm eval:memory --suite retrieval` on the PostgreSQL/native runtime toolchain.
It executes synthetic native turns and checks every manifest decision, including ranked
and excluded items, against the committed labels in `tests/evals/retrieval/corpus/`.
The corpus SHA-256 covers the exact bytes of `corpus.json`; `sha256.txt` freezes it.
`baseline.json` beside the corpus records the first successful run. Reports default to
`.qualification/memory-retrieval.json`; `--out <file>` selects an evidence destination.

Reports identify the corpus, lexical index version and Git candidate. Precision@k is
micro-averaged over the returned first k labelled items; recall@k uses the literal
expected set. An empty denominator is `null`, rather than a perfect score. Scopes
with no authorized expected items have no recall denominator. There is no quality
threshold pending baseline review; any unauthorized item in any manifest decision
fails independently of quality. Full corpus execution belongs to nightly
Qualification, with the runtime file registered as tier 2, never the per-PR suite.

The corpus's `public` scope means the existing published space/world sources visible
to authorized members, stored with `conversation` privacy. It does not mean anonymous
access or `public_scene` ingestion (which the contract refuses). The relationship
item is a real private relationship projection and revision fixture; current retrieval
has no relationship source writer, so its labelled expected set is empty and recall
is `null`. It must never appear as a candidate or manifest exclusion. Cross-tenant
and cross-world documents reuse the keeper's actor name to exercise identity isolation.
