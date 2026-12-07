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
