# Fixtures and differential

`packages/kernel/test/pack-fixtures/` holds two independent packs, weather shelter and lantern
vigil. `weather-needs.long-run.test.ts` (`pnpm test:long-run`) builds them and refuses 25 mutated
sources. It checks reorder, rebuild, version and hash-change behaviour, then runs the same code in
Node and in workerd. The evidence pairs every output with its full input identity: manifest digest
and each resource's path, sha256 and byte length. `packComparisons` compares identities and outputs.

[word-budget]: # (80)
