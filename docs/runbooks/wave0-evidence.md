# Freezing Wave 0 evidence

Use the `evidence-manifest.json` from the passing Qualification job's `qualification-evidence` artifact and the same candidate's `deployment-staging-<commit>` artifact from Guarded release. The staging deploy and its read-only plan and cloud suite must have passed. Write the maintainer's acceptance as JSON with the exact `commit`, a `review` link, and a `reason` for accepting the historical timing of the Wave 0 exit.

```sh
pnpm freeze:wave0 <qualification-manifest> <deployment-manifest> <staging-run-id> <acceptance.json> <out-dir>
```

The command writes `wave0-manifest.json` and `wave0-manifest.json.sha256`. Verify the checksum from the output directory with `sha256sum --check wave0-manifest.json.sha256`. Attach both files to the GitHub release for the qualified candidate and put the SHA-256 digest in its release notes.
