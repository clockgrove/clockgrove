# Documentation frontmatter validator usage

`schemas/doc_validator.py` validates the metadata block at the top of ADRs and wave plans. It uses only the Python standard library. `pnpm run verify:docs` runs it over `docs/adr/*.md` and `docs/waves/*.md`, then runs its tests, including the [offline Markdown link check](../../scripts/check-doc-links.mjs) with Node.js; the Quality workflow runs that command.

[word-budget]: # (44)

## Format

The document starts with a level-1 title, then `**Field:** value` lines, ended by a `---` line. A field may not be empty or repeated, and an unrecognized field is refused. Dates use `Month DD, YYYY`; `Version` is dotted numbers.

| | ADR | Wave plan |
| --- | --- | --- |
| Title starts with | `# ADR:` or `# Clockgrove Architecture Decision:` | `# Clockgrove Wave ` |
| `Status` | `Accepted`, `Proposed`, `Draft` or `Superseded` | one of `WAVE_ALLOWED_STATUSES` in the script |
| Required | `Status`; `Date` or `Decision date`; `Applies to` or `Accepted baseline` | `Status`, `Version`, `Date`, `Wave` |
| Optional | `Version`, `Scope`, `Supersedes` | `Assumption`, `Assumptions`, `Decision source`, `Development tooling`, `Pendulum execution`, `Filename note`, `Visual reference` |

An ADR's `Applies to` or `Accepted baseline` must name the waves it applies to. A wave plan's `Decision source` must name a `clockgrove-adr-*.md` file. Each error message names the rule it broke.

[word-budget]: # (160)

## Running the validator

```bash
python3 schemas/doc_validator.py adr docs/adr/clockgrove-adr-actor-decision-ladder.md
python3 schemas/doc_validator.py wave docs/waves/clockgrove-wave-6-context-memory-learning-implementation-plan.md
python3 -m unittest schemas.test_doc_validator
```

It prints `<path>: valid` or `<path>: invalid` with the errors, and exits 1 when any file is invalid.

[word-budget]: # (56)
