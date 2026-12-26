---
name: clockgrove-objective
description: "Clockgrove's rules for working a Pendulum Objective in the clockgrove/clockgrove repository: the canonical commands, the test budget and its command, the six design-checklist questions, documentation conventions and protected paths. Load alongside pendulum-objective-plan, pendulum-implement-split, pendulum-prove-acceptance and pendulum-deliver-pr whenever the current repository is Clockgrove and the task is a pendulum:objective issue or a change that must pass pnpm check."
---

# Working a Clockgrove Objective

Authority is `AGENTS.md`, then `docs/runbooks/development.md`, `testing.md` and `design-checklist.md`. This page distils them; where they differ, they win. Start from AGENTS.md's Documentation map and read only the contract of the package you touch.

## Canonical commands

Install first: `pnpm install --frozen-lockfile --ignore-scripts`. If an install script not approved under `allowBuilds` runs, stop and report. Work in the checkout you were given; create no extra git worktrees, since pnpm installs in each.

While you work, run only what covers your change: `pnpm format`, `pnpm --filter <package> run check` for each package you touch, and the test files your change touches. Pendulum's own pass and CI run the whole list once, so don't repeat it:

```
pnpm format                      # Biome write; pnpm check only verifies
pnpm check                       # Biome, turbo check, depcruise, boundaries, test budget, doc links
pnpm test                        # offline unit and short integration
pnpm run test:db                 # needs PostgreSQL 18 (any minor release) with pgvector 1.0.x or 0.8.6+
pnpm run db:verify
pnpm run verify:docs             # ADR and wave-plan metadata; needs python3
```

- `scripts/ci/toolchain.sh postgresql pgvector` installs the PostgreSQL 18 toolchain on Ubuntu 26.04.
- Do not edit the bodies of the `check`, `test`, `test:db`, `test:runtime` or `verify:docs` scripts.
- `verify:supply-chain` reads the npm registry and is not a validation command here.
- `tests/ci/qualify-wave1.test.mjs` fails on a shallow or single-commit checkout. That is a checkout fact, not your defect.
- The engine runs no browser, except in `scripts/browser-host/` with `tests/browser-host/` and in `templates/game-target/`. Elsewhere `pnpm check` refuses Playwright, `@vitest/browser` and browser launches.

## Tests and the budget

- Unit tests are scaffolding: write them while building, delete them before handoff. New unit-test files are allowed only under `unitTestAreas` in `scripts/test-budget.json`.
- Lasting tests: one integration test per acceptance claim through the real path (native owner, PostgreSQL, HTTP), asserting exact values. Name them `*.postgres.test.ts`, `*.long-run.test.ts` or `*.journey.*.test.ts`. Goldens and the `tests/database/` attack suite also stay.
- Every Vitest timeout is at least 30,000 ms. Aim for its tier's budget in `scripts/test-file-limit.json`: 30 s for tier 0, which pull requests run, and 60 s for tiers 1 and 2. Going over is reported, not failed. Long runs (`*.long-run.test.*`) are exempt (docs/runbooks/testing.md, "Test tiers").
- Budget: `node scripts/check-test-budget.mjs`, run by `pnpm check`. Net test lines (added minus deleted) may not exceed half the added production lines plus `testLineAllowance` (300).
- Without `origin/main`, run it with `CONTRACT_BASE_COMMIT=<40-hex base commit>`.
- Only the owner adds a `testLineExceptions` entry. Never add one, raise the allowance or edit `scripts/test-budget.json`. Over budget means smaller tests.

## The six design-checklist questions

Answer all six in the plan comment before code, and in the PR body with `file:line` evidence. `n/a` needs a reason.

1. **Authority.** Who may trigger each new action, through which grant? Is it the narrowest grant that fits?
2. **Growth and retention.** Does any new table, row set, key or queue grow with time or traffic? What bounds it? Every append-only table has an entry in `db/retention.json`.
3. **Identity and attribution.** Who is each new action attributed to? Is that identity stable and meaningful?
4. **Hot-path cost.** What does the change add to every request or command: queries, transactions, round trips?
5. **Test independence.** Could the same bug pass the test because the expected side uses the code under test?
6. **Sourced numbers.** Does every limit, budget, retry count or timeout cite its source or decision?

## Documentation conventions

- A new or extended subsystem contract goes in `packages/<package>/docs/<subsystem>.md` and is listed nowhere else; its first lines say what it covers.
- Package READMEs stay about 150 lines and change only for user-facing usage. Cross-package protocols live under `docs/protocols/`.
- Every repository-relative Markdown link and anchor must resolve (`pnpm check`).
- Issues carry a native type and exactly one of `P0`, `P1`, `P2`.

## Protected paths

- Never change `scripts/test-budget.json`, `scripts/test-file-limit.json` or `scripts/ci/toolchain.sh`; they are `PENDULUM_PROTECTED_PATHS` in `.github/workflows/pendulum.yml`.
- Never commit to `.github/`, `.agents/skills/` or `.claude/`. Add no tool-orchestration workflow, vendored tool code or secret.
- Provider SDK types stay behind project-owned adapters. Cloudflare types stay in the runtime's Cloudflare entry and adapter modules.
- PostgreSQL is the canonical durable history; nothing else becomes world-truth authority.

[word-budget]: # (770)
