# Wave 6 local qualification

From a clean candidate checkout with the native runtime, PostgreSQL and pgvector installed, run the registered command.

```sh
pnpm qualify:wave6 --out "$TMPDIR/wave6-candidate"
```

The command runs the registered retrieval, consolidation, learning, vector, inspector, native lifecycle and teaching checks. The local manifest records each protected prerequisite commit, each missing issue, the source commit and tree, pack and route versions, corpus digests, measured decision and retrieval results, and journal replay hashes. Exit 0 means every local check passed. Exit 1 leaves an inspectable incomplete manifest.

Run one stage with `--only learning` or another stage listed by `--help`. Use the same output directory to collect other stages from the same clean commit. `--assemble` rereads captured files and rechecks the source, registered command and artifact hashes. A stage whose receipt exists is reused. An interrupted stage requires a fresh output directory. Store the directory privately. Raw reports can include cognition visible only to the authorized fixture participant.

A registered native case that measures evidence across multiple events can call `recordWave6Observation` from `apps/runtime/test/world-owner/wave6-evidence.ts` to emit an optional private receipt in `CLOCKGROVE_WAVE6_EVIDENCE_DIR`. Each record contains its repository-relative `file`, exact Vitest `fullName` and measured `evidence`. The assembler requires each matching case to pass. Native and paired-learning measurements can share a rubric item. Incomplete items retain the names and hashes of observations already witnessed. The manifest lists their source cases and field names, and conflicting values invalidate that item. `--native-file` can include another registered runtime case. The observation checks in `scripts/ci/wave6-manifest.mjs` define the measured fields for epistemic provenance, policy fallback, a recipient-authored edition, guide withdrawal, embedding deletion/rebuild, and physical progress during model, indexing and consolidation failure. Missing observations stay visible by name.

Branch belief divergence belongs to #529. Independent creator recognition needs at least two of three correct responses for #560.

## Hosted retrieval

Dispatch Qualification with `hosted` set to `qualify:wave6:staging` after deploying the candidate to staging. Approve the staging environment. The command measures exact FTS and pgvector retrieval on a fixed corpus in the fixture database. Download and unpack that run's hosted evidence artifact outside the checkout. From the same clean commit, include it during collection or reassemble existing local evidence.

```sh
pnpm qualify:wave6 --out "$TMPDIR/wave6-candidate" --assemble --hosted-evidence "$TMPDIR/hosted-evidence"
```

Point to the directory containing `hosted-evidence.json`. The manifest cites the qualification run, digest, candidate and staging deploy run with recall and latency in milliseconds for each method. Failed, mismatched or modified evidence stops assembly. Without the artifact, `hostedQualification` stays pending. Running the staging command locally reports `hosted only` and cannot qualify staging.
