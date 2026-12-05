---
name: deterministic-world-kernel
description: Clockgrove's rules for the deterministic physical kernel in clockgrove/clockgrove (packages/kernel, packages/domain, packages/simulator and the world commands that drive them). Use when implementing or reviewing simulation time, schedules and catch-up, named randomness, spatial movement, containment and resources, rules, lifecycle, utility decisions, or anything that must stay deterministic and replayable.
---

# Deterministic world kernel

The kernel answers **what actually happened**. Cognition may perceive, interpret and propose; it never bypasses the kernel.

## Where the contracts live

Start from the Documentation map in `AGENTS.md` and read only the subsystem you touch. These win over this page.

- `packages/kernel/docs/`: executor, random streams, scheduler, containment, spatial movement, perception, environment, ecology, wellbeing, utility decisions, lifecycle, rules.
- `packages/domain/docs/`: the matching domain contracts and the component catalog.
- `packages/simulator/docs/`: genesis, scenarios, verification, pack conformance, CLI.
- Cross-wave authority: `docs/clockgrove-cloudflare-implementation-plan.md`, the Wave 1 plan, and `docs/adr/clockgrove-adr-actor-decision-ladder.md`.
- The closed-world decision: `docs/clockgrove-documentation-index.md`, "Closed-world resource decision".

## Rules

- **The kernel is pure.** No clock, entropy, environment or I/O; return typed refusals instead of throwing. `scripts/check-determinism.mjs` (run by `pnpm check`) refuses them in `packages/domain`, `kernel`, `world-pack-sdk` and `simulator`.
- **Mutation goes through typed commands.** A world change enters through the executor and commits through the journal (`executeWorldCommand`). Never mutate canonical state from UI, model or tool callbacks, Durable Object memory, cron handlers or scripts; they skip validation, attribution and replay.
- **Models propose, the kernel commits.** Revalidate every proposal at commit, since perception may be stale. Tiers 1–3 of the decision ladder (reflex, utility, compiled policy) run the world with no model.
- **Closed world.** Every resource increase has a journaled cause: rain collection, plant yield, a transfer, or a declared boundary trip. The scenario runner refuses a transition without one (`RESOURCE_CAUSE_INVARIANT`). Genesis quantities are declared initial inventory.
- **Randomness is data.** Draw only from named random streams. Persist and restore their state; never reinitialize on restart. Model output is a recorded input.
- **Simulation time is not wall time.** Schedules carry simulation deadlines. Catch-up (`catchUpSchedules`) is bounded per call and versioned; chained bounded calls equal one unbounded call. Compute the next deadline instead of ticking dormant actors.
- **The world can sleep.** Awake and asleep runs reach the declared same result. An aggregate approximation is declared, engine-versioned and covered by goldens.
- **Spatial identity is semantic.** World, timeline, space, region and object IDs are durable. The loose-quadtree index is rebuildable routing state; neither it nor any renderer leaks identifiers into domain contracts.
- **Containment invariants hold.** One placement per object per timeline; no cross-world or cross-timeline edges; acyclic, bounded nesting; possession is not ownership; mobility is not use authorization; concurrent moves resolve to one winner through expected revisions.
- **Rules are bounded data.** Versioned, deterministic, cooldown- and fan-out-bounded, emitting typed command intents (`evaluateRules`). No code in pack data.
- **Engine, not world.** No world-specific branches. `worlds/fixture` keeps running unchanged as the portability proof.

## Testing

Follow `docs/runbooks/testing.md`. Scenario goldens and replay/parity runs prove determinism across every scenario; keep one integration test per claim. Pure, tricky algorithms (canonical hashing, codecs, random streams) keep unit tests only in `unitTestAreas` of `scripts/test-budget.json`. Goldens are reviewed: `pnpm run goldens:regenerate` rewrites them, and you review the diff (`packages/simulator/docs/conformance.md`, "Reviewing a changed reference"). The suite never rewrites them.

## Reject

- "The model decides the final state."
- Hidden wall-clock reads or unrecorded randomness in reducers.
- Per-frame canonical writes, or ticking every dormant actor.
- Resource creation without a journaled cause.
- Renderer, index, Cloudflare or provider identifiers in domain contracts.
- Database edits that bypass command and event semantics.

## For a kernel change, state

The command and its inputs, the invariants, the deterministic transition, emitted events and schedules, replay and catch-up behaviour, the concurrency rule, and the test that proves it.
