# ADR: Space confinement of private actor data

**Status:** Proposed  
**Version:** 1.0  
**Date:** December 13, 2026  
**Applies to:** implementation Waves 8–9  
**Scope:** which memberships reach an actor's `private_cognition` rows

---

## Context

A world membership names one space. Routes check the caller's membership in the space a request
names, but the private readers then filtered only by tenant, world, timeline and actor, and
row-level security checked only the tenant and the session ceiling. So a member of space A could
name its own space with the ID of an actor in space B and read, or change, that actor's documents,
memories, beliefs and relationships ([issue 1236](https://github.com/clockgrove/clockgrove/issues/1236)).

## Decision

**Who sees an actor's private rows.** A row keyed by an actor and classed `private_cognition` is
visible only when the session ceiling admits the class and one of these holds:

1. the caller is the world's system principal, `system:world:<world>`, or the transaction is that
   world's owner step (below);
2. the caller holds a membership in force, admitting `private_cognition`, on the row's timeline or
   one of its fork ancestors, **in the space the actor is placed in**;
3. the caller holds such a membership in **every space** that timeline registers in
   `timeline_partitions`. This is world-wide reach: an actor the graph places nowhere is visible
   through it, and through the system principal, only.

Membership in a space whose ceiling lacks `private_cognition` adds no reach, even when another
membership supplies the session ceiling. The existing participant paths are unchanged: a
conversation participant still reads the addressed actor's session documents and memories.

**Where an actor is placed.** Its latest `located-in` edge in the world graph, followed through
the locations that hold it to a space node. Each link is the row timeline's own, else its nearest
fork ancestor's, since a fork inherits the graph it does not rewrite.

**When an actor moves.** Visibility follows the actor's current placement, not the space where a
row was recorded. After a move from A to B, B's members see the actor's whole private history,
including rows written while it lived in A, and A's members keep no reach unless they are
world-wide. An actor's cognition is one continuous mind; splitting it by recording space would
give B's members a partial mind and leave A's members reading an actor no longer theirs. The
policy-binding read already resolves an actor by its current `located-in`. Crossing spaces is not
supported yet ([spatial movement](../../packages/kernel/docs/spatial-movement.md)), so this fixes
the rule before it is reachable.

**The world's owner step.** A command's kernel step, forks and the birth handoff load every
actor's cognition whoever issued the command: the kernel's input has no privacy class, and its
outcome must not depend on the caller's spaces. `asWorldOwner` already raises the ceiling for that
step; it now also marks the world (`app.world_step`), which reaches every actor of that world for
the step only. It is a session setting the runtime installs, trusted like the principal and
ceiling.

**Enforcement.** Each statement computes the caller's reach once
(`clockgrove.runtime_private_actors()` and `runtime_private_timelines()`). The row-level security
of `actor_documents` and `actor_document_versions` (reads and inserts), `cognitive_events`,
`actor_beliefs`, `actor_relationships`, `cognitive_search`, `actor_policy_bindings`,
`actor_policy_retirements`, `consolidation_jobs` (actor jobs), and the private branch of
`actor_mutes` and `actor_mute_changes` tests each row against it; `runtime_actor_visible` checks
one actor, for the inspector branch of `runtime_actor_memory_reader` and the household read. A
hidden actor reads as absent: a document read answers 404 `document_not_found`, a household read
answers `subjective: "withheld"`, and a change set naming it refuses with `document_not_found`.
None reveals that private rows exist.

**Out of scope.** `operator_evidence` reads; `public_scene` graph and household facts; graph
claims, already gated by their source space; and partition-keyed cognition
(`partition_cognition`, `snapshot_cognition`, `decision_utility_inputs`).

## Consequences

- An operator who inspects every space needs a membership admitting `private_cognition` in each.
- Each statement on a private table walks the placements of the caller's worlds once.
- `apps/runtime/test/space-confinement.postgres.test.ts` proves the refusal through the routes and
  directly under the runtime role, the positive read in the member's own space, and world-wide
  reach.
