---
name: delivery-wave-planning
description: How Clockgrove sequences product work into waves, Objectives and exit evidence in clockgrove/clockgrove. Use when amending a wave plan in docs/waves/, writing a pendulum:objective issue from a wave plan, changing roadmap sequencing, defining exit evidence, or deciding whether a capability belongs in the current wave or only as a seam for later.
---

# Clockgrove Delivery Wave Planning

Clockgrove builds one cumulative path. No competing architectures or "try both" experiments on the product path.

## Authority

These win over this page.

- `docs/adr/clockgrove-adr-incremental-wave-delivery-and-evidence.md`: waves, Objectives, checkpoints, readiness versus qualification, evidence comparison.
- `docs/clockgrove-documentation-index.md` §5 (wave table), §6 (tracks), §10 (baseline revision rule).
- The wave plans in `docs/waves/`, validated by `pnpm run verify:docs`.
- `AGENTS.md`, Delivery record and Validation and completion.

## The model

- **Tracks:** Waves 0–9 are the open-source track to GA. Waves 10–12 are parked: Clockgrove is an engine developers deploy themselves, not a hosted service.
- **A wave** is a substantial, mostly sequential workstream with many Objectives and full exit obligations. It is a qualification boundary, not a sprint.
- **An Objective** is one complete, testable capability with one owner and a declared acceptance surface. The `pendulum:objective` label goes only on new product work from a wave plan. Gaps, regressions, maintenance, amendments and re-qualification are plain `Bug`, `Task` or `Feature` issues.
- **Work packets** (`RW-xxxx` in each plan) describe responsibility and dependencies. They feed Objective planning; they are not one Objective each.
- **GitHub is the live status.** Issues and PRs hold scheduling, scope and evidence. Plans describe contracts and order, never status.

## Writing an Objective from a plan

Write product intent, not an implementation plan. Include:

- the outcome and its non-goals;
- the owning wave and the packets it draws on;
- observable exit facts, with any required proof stated in the fact (an exact value, an independent recomputation, a golden);
- the invariants it must keep;
- its prerequisites, each already on `main`;
- links to the canonical sources;
- open questions only for real ambiguity.

Leave out likely files, Work Item splits, test design and evidence layouts; they go stale. Set native type and one priority as `AGENTS.md` requires. Put every decision in the issue body before applying the label.

## Readiness

Full qualification of the preceding wave is the default entry condition. ADR §3 lets a named Objective consume an accepted subset of an earlier wave; its issue names the prerequisites and evidence, pending wave-exit obligations, the test surface and who owns the remaining qualification. A missing safety prerequisite (authorization, privacy, RLS, journal integrity, recovery) is a blocker.

Parallelize only independent capabilities with isolated resources. A moving shared contract has one owner.

## Seam versus premature feature

Ask what must be true now so a later capability does not force a rewrite of durable identity or history. Build that seam and nothing more: renderer-neutral spatial contracts before full 3D, the `ActorProcess` contract before long-running actors, attribution fields before billing.

Before adding work to a wave, ask whether it proves this wave's outcome, keeps an accepted later capability possible, or is attractive infrastructure a fixture, fake or adapter could stand in for.

A **sequencing non-goal** is deferred but preserved; a **permanent invariant** is disallowed unless an ADR reopens it. Full 3D is deferred; cross-world live object portability is out of scope.

## Exit evidence

Never exit on merged code or closed child issues. Use the plan's exit checklist and the ADR's comparison rules: exact comparison for artifacts, serialization, replay hashes and literal citations; declared semantic invariants for capability outcomes. Keep implemented, integrated, locally accepted and fully qualified evidence distinct. A checkpoint is not a release.

## Changing the plan

1. Decide whether product intent changed or only ordering.
2. If semantics changed, update the controlling ADR, PRD or architecture first.
3. Update every affected wave plan and the index version table (index §10).
4. A wave plan never silently overrides an accepted cross-cutting ADR.

## Anti-patterns

Vague mega-packets ("implement memory"), parallel competing architectures, exits proven by a happy-path demo, billing or provisioning before the runtime is qualified, and a later wave excusing a shortcut that corrupts an earlier durable contract.
