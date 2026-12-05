---
name: typescript-implementation-discipline
description: Implementation rules for Clockgrove TypeScript. Use when writing or reviewing code in packages/ or apps/, especially package boundaries, IDs and domain types, boundary validation, deterministic kernel logic, command results and errors, idempotency, transactions and dispatch, persistence, provider adapters and structured logs.
---

# TypeScript implementation discipline

Make the right path easy and a boundary violation obvious.

## Read first

These win over this page.

- `docs/clockgrove-cloudflare-implementation-plan.md` §5.2 dependency direction, §5.3 ports, §5.4 coding conventions, §6 IDs and envelopes.
- `dependency-cruiser.config.mjs` and `scripts/check-boundaries.mjs`: the enforced package rules (`pnpm check`).
- `AGENTS.md`, Dependencies: an existing SDK or library before your own; exceptions get an ADR.
- `docs/runbooks/development.md`, `testing.md` and `design-checklist.md`.
- The lockfile and `tsconfig.base.json` for versions and compiler settings, never prose.

## Rules

- **Dependencies point inward.** `contracts <- domain <- kernel <- application <- persistence <- apps/runtime`. `packages/client` depends only on `contracts`, and its text client only on the client SDK. Domain and kernel import no Cloudflare, SQL, model, browser, telemetry or environment code. No package imports a renderer library. Production never imports `testkit`. Dependency-cruiser fails `pnpm check` otherwise.
- **Branded IDs, never overloaded.** Every ID is an opaque branded string; a run ID is not a trace ID, and a provider subject is not a principal ID. Keep simulation versus wall time, quantity with unit, and revision versus epoch as distinct types.
- **Validate once, at the boundary.** HTTP and WebSocket requests, queue and Workflow messages, model structured output, MCP arguments and results, webhooks, pack imports and versioned JSON from the database get strict decoders. Inside, pass typed values. A schema-valid identity field stays untrusted until trusted composition resolves it.
- **No hidden nondeterminism in canon.** Pass simulation time, random stream state, revisions and policy versions in. Deterministic IDs come from the injected `IdSource`.
- **Results, not exceptions, for domain outcomes.** A command result distinguishes accepted, stale revision, denied with a safe reason, not found in scope, invariant violation and idempotent replay. Exceptions are for infrastructure faults. Errors carry stable codes and correlation identity.
- **Idempotency is in the contract.** Stable operation IDs and durable receipts for commands, provisioning steps, queue and Workflow handlers and external effects. Same ID and bytes returns the stored result; same ID with different bytes is an invariant failure.
- **Commit and dispatch together.** When a commit implies later delivery, record the dispatch in the same transaction, then deliver and reconcile.
- **The database enforces invariants** that must hold under concurrency (cross-world containment, append-only journals). Every append-only table has a `db/retention.json` entry.
- **Wrap seams that matter.** Ports exist where provider replacement, testing, authority or durable contracts depend on them (`ModelGateway`, `ToolExecutionPort`, `SpatialIndexPort`, `AuthProviderPort`). Do not wrap trivial libraries. Provider SDK types never enter durable contracts.
- **Logs are not evidence.** Structured logs carry world, timeline, command and run IDs, epochs and safe error codes. Secrets and private payloads are denied by default.
- **Readable for the next agent.** Explicit names, small modules with clear owners, exhaustive tagged unions, comments that state invariants and reasons, TSDoc on exported APIs, contracts in `packages/<package>/docs/`.

## Tests

Unit tests are scaffolding, deleted before handoff unless they sit in a `unitTestAreas` directory. Keep one integration test per claim through the real path, with exact values whose expected side does not reuse the code under test. `pnpm check` enforces the test budget.

## Reject

Provider SDK types in domain contracts, unbranded string IDs at boundaries, hidden clock or randomness in reducers, direct SQL from unrelated layers, generic retry around non-idempotent effects, `any` to dodge a contract, mutable ledger or history rows, package cycles, unrecorded hand-written protocol or codec code.
