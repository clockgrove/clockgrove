# Component evidence

The rain/needs harness runs two typed component fixtures, `weather` and `garden`
(`test/component-fixtures/`). In Node and in local workerd it builds the domain's production
catalog registry, resolves pinned archetype and trait versions, and projects objects through
`projectEffectiveObjectsToWorldState`. Kernel routines read that projection.

- A whole-component Shelter (`clockgrove.shelter`) override lowers the primary shelter's
  protection from 10000 to 1000, so the secondary cover becomes the chosen shelter.
- A WeatherExposure override (`weatherProtection`) is the resident's own coat. It protects the
  resident and makes no object a shelter.
- Archetype defaults come first, then pinned traits (recursively), typed instance replacements and
  timeline state. Conflicting trait writers need identical canonical values or an explicit pinned
  writer; traversal order gives no precedence. Versions never float.

The long-run evidence test is `test/weather-needs.long-run.test.ts`, run by `pnpm test:long-run`.
Review must read the complete report bodies of the current candidate; a command exit or cached
output is not evidence. Wave 1 exit evidence is the manifest `pnpm run qualify:wave1` writes (see
the [development runbook](../../../docs/runbooks/development.md)).

[word-budget]: # (167)

## Evidence report files

The test writes exactly twelve files into one fresh `mkdtemp` directory under `TMPDIR`:

| File | Body |
| --- | --- |
| `node.json`, `workers.json` | `{ runtime, evidence }`; `evidence` holds `schemaVersion`, `composition`, `components`, `historical`, `packs`, `executor` and `containment`. |
| `comparison.json` | Top-level comparison fields, including `comparisons`, `packComparisons`, `containment`, `executor` and the `wellbeing` summary. |
| `spatial.json`, `perception.json`, `scheduler.json`, `environment.json`, `ecology.json`, `decisions.json`, `lifecycle.json` | `{ schemaVersion: 1, section, node: { runtime, evidence }, workers: { runtime, evidence }, comparison }`. |
| `wellbeing-node.json`, `wellbeing-workers.json` | `{ schemaVersion: 1, section: "wellbeing", runtime, evidence }`. |

A section `comparison` holds `equal`, `nodeHash`, `workersHash` and section-specific counts and
hashes.

- Each file is checked against 1048576 UTF-8 bytes before writing and read back at most that size.
  An oversized file fails the run and names the file; nothing is truncated.
- `reportDirectoryProblems` in `test/spatial-evidence.ts` validates the listing and every body; the
  test asserts it finds no problems.
- The run prints one line, `Clockgrove component evidence: ` followed by the absolute directory.
- A new section gets its own `<section>.json`, or per-runtime files when both bodies exceed
  768 KiB.

[word-budget]: # (233)
