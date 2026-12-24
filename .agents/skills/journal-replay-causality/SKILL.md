---
name: journal-replay-causality
description: Clockgrove's rules for the PostgreSQL journal, attribution, authority evidence, projections, replay, snapshots, causal inspection (Why) and preview timelines in clockgrove/clockgrove. Use when adding a command or event family, touching the journal transaction, dispatch or outbox, a projection, the causal inspector, replay or snapshot code, or timeline and branch semantics.
---

# Journal, replay and causality

History answers: what happened, who or what caused it, which authority allowed or denied it, what evidence existed, what state followed, and whether replay reproduces it. Why, return summaries, recovery, timelines and authoring all read the journal.

## Where the contracts live

These win over this page.

- `docs/runbooks/journal-replay.md`: the canonical transaction, world commands, dispatch, idempotency and failures, snapshots, the causal inspector, replay.
- `docs/protocols/shared-contracts.md`: IDs, attribution, privacy classes, ordering, receipts and the event registry.
- `docs/protocols/realtime-projection.md` and `docs/protocols/runs.md`: projection delivery and run evidence.
- `docs/protocols/timelines.md` for forks and preview; `docs/adr/clockgrove-adr-field-guides-and-counterfactual-why.md` for counterfactual Why.

## Rules

- **PostgreSQL is the only canonical history.** Durable Objects, queues, caches, indexes and client state can be rebuilt.
- **One transaction holds the evidence.** The command receipt, authority decision, events, partition state, schedule changes and dispatch intent commit together. Dispatch happens after commit and is best-effort, so it is never the only record.
- **Record denials.** A denial commits a rejected receipt with its decision and moves no head.
- **Keep IDs distinct.**

  | ID | Meaning |
  | --- | --- |
  | `commandId` | the idempotent request |
  | `actionId` | the attributed action (`attribution.causalRootActionId`) |
  | `eventId` | a committed fact |
  | `causationId` | the command's declared cause |
  | `authorityDecisionId` | the immutable allow or deny |
  | `correlationId` | groups work; never causation or authorship |
  | `sessionId`, run IDs | execution context, not authorship |

- **Attribution is resolved server-side.** Clients, models and tools never assert their own principal, persona or authority. Through actor, rule, scheduler and tool layers, keep the causal root.
- **History is additive.** Corrections are new events or compensating commands, never edited rows.
- **Projections are derived:** monotonic revisions per scope, gap detection with backfill or snapshot, deterministic rebuild, audience and privacy filtering before delivery.
- **Replay never repeats side effects.** It writes and resends nothing, and reuses recorded model, tool and provider results. Snapshots speed replay but never override the journal.
- **Why reads stored evidence**: receipts, decisions, events, schedules and decision traces. It never reconstructs decisions from current state or exposes chain-of-thought.
- **Preview stays in its timeline.** Fork at a stable barrier and keep preview effects timeline-local. Promote by reissuing fresh intent against the live head, never by copying preview events or stale decisions.
- **Reconcile uncertain external effects**, with stable IDs and receipts at every durable boundary; never retry blindly.

## Testing

Follow `docs/runbooks/testing.md`: one integration test per claim through PostgreSQL (`*.postgres.test.ts`, run by `pnpm run test:db`), goldens for byte-pinned formats, and `tests/database/` for authorization and isolation. Claims worth proving: an exact retry returns the stored outcome; a stale revision writes nothing; replay from birth and from a snapshot match the live hash; a denial leaves evidence; privacy filtering holds per audience.

## Reject

Mutable history rows as corrections, client-supplied or late attribution, causal explanations from current state, branch promotion by copying events, replay that re-executes money, email or tool effects, projections that cannot be rebuilt.

## For a new event family or workflow, state

The command, action and event IDs, attribution and causal links, the transaction boundary, projection behaviour, replay semantics, failure and retry rules, the privacy class, and the test that proves reconstruction.

[word-budget]: # (660)
