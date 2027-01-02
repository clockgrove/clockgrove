---
name: delivery-wave-planning
description: Plan Clockgrove Objectives, dependencies, checkpoints and release evidence.
---

# Clockgrove delivery planning

Clockgrove builds one cumulative path. No competing architectures or "try both" experiments on the product path.

## Authority

These win over this page.

- `docs/adr/clockgrove-adr-incremental-wave-delivery-and-evidence.md`: waves, Objectives, checkpoints, readiness versus qualification, evidence comparison.
- `docs/clockgrove-documentation-index.md` for authority and changing a decision.
- `docs/release-bar.md` for 1.0 claims and evidence.
- `AGENTS.md`, Delivery record and Validation and completion.

## The model

- **Scope.** Developers host the engine themselves, including for multiplayer worlds.
- **An Objective** is one complete, testable capability with one owner and a declared acceptance surface. The `pendulum:objective` label marks work Pendulum builds: features, bugs, regressions, maintenance and cleanup alike. Only very small fixes, plan amendments and qualification runs are done directly.
- **GitHub is the live status.** Issues and PRs hold scheduling, scope and evidence.

## Writing an Objective

Write product intent, not an implementation plan. Include:

- the outcome and its non-goals;
- the relevant release claim and dependencies;
- observable exit facts, with any required proof stated in the fact (an exact value, an independent recomputation, a golden);
- the invariants it must keep;
- its prerequisites, each already on `main`;
- links to the canonical sources;
- for engine work, three unlike worlds that would use it. Its tests use small packs, and what only one world needs goes in that world's pack;
- open questions only for real ambiguity.

Put what you found in the issue's `## Context`: the file and line, the measurement, the failing test. Leave out Work Item splits, test design and evidence layouts; they go stale. The `pendulum-file` skill has the rest: how to cut the work, and the fresh check against the code before several start. Set native type and one priority as `AGENTS.md` requires. Put every decision in the issue body before applying the label.

## Readiness

Qualify prerequisites first. ADR §3 permits a named Objective to consume an accepted subset. Name the evidence, remaining obligations, test surface and qualification owner. Missing authorization, privacy, RLS, journal integrity or recovery is a blocker.

Parallelize only independent capabilities with isolated resources. A moving shared contract has one owner.

## Seam versus premature feature

Ask what must be true now so a later capability does not force a rewrite of durable identity or history. Build that seam and nothing more: renderer-neutral spatial contracts before full 3D, the `ActorProcess` contract before long-running actors, attribution fields before billing.

Before adding work, ask which outcome needs it now and which later capabilities only need an extension point.

A **sequencing non-goal** is deferred but preserved; a **permanent invariant** is disallowed unless an ADR reopens it. Full 3D is deferred; cross-world live object portability is out of scope.

## Exit evidence

Never exit on merged code or closed child issues. Use the Objective's acceptance criteria and release bar and the ADR's comparison rules: exact comparison for artifacts, serialization, replay hashes and literal citations; declared semantic invariants for capability outcomes. Keep implemented, integrated, locally accepted and fully qualified evidence distinct. A checkpoint is not a release.

## Changing the plan

1. Decide whether product intent changed or only ordering.
2. If semantics changed, update the controlling ADR first.
3. Update the affected contracts and release bar.
4. Follow accepted cross-cutting ADRs.

## Anti-patterns

Vague mega-packets ("implement memory"), parallel competing architectures, exits proven by a happy-path demo, billing or provisioning before the runtime is qualified, and a later wave excusing a shortcut that corrupts an earlier durable contract.
