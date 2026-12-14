# ADR: Space confinement of private actor data

**Status:** Proposed  
**Version:** 1.0  
**Date:** December 13, 2026  
**Applies to:** implementation Waves 8–9  
**Scope:** which memberships reach an actor's or a partition's `private_cognition` rows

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

1. the caller is the world's system principal, `system:world:<world>`, or the transaction is the
   owner step of the row's timeline or of a timeline forked from it (below);
2. the caller **reaches the space the actor is placed in** on the row's timeline;
3. the caller reaches **every space** registered in `timeline_partitions` on that timeline or any
   of its fork ancestors, up to the root. A branch installs partitions lazily, so its own rows never
   decide this, and a fork chain deeper than the 16-timeline walk is never world-wide.
   This is world-wide reach: an actor the graph places nowhere is visible through it, and through
   the system principal, only.

A membership in force admitting `private_cognition` reaches its space on its timeline and on every
timeline forked from it, unless the caller's membership of that space is revoked on a timeline
nearer the fork, as `physical_branch_member` withdraws it.

A partition-keyed private row (`partition_cognition`, `snapshot_cognition` through its snapshot,
`decision_cognition_reads`, `decision_utility_inputs`) belongs to its partition's space: it is
visible to the system principal, to a world-wide caller (3), or to a caller who reaches that space
on the row's timeline.

Membership in a space whose ceiling lacks `private_cognition` adds no reach, even when another
membership supplies the session ceiling. A conversation participant reads the addressed actor's
session documents and memories only while it may act in the session's space, by the caller rule
below; when its membership there ends, every open session loses that reach at once. The session's
own messages and turns stay readable to it.

**Where an actor is placed.** Its latest `located-in` edge in the world graph, followed through
the locations that hold it to a space node. Each link is the row timeline's own, else its nearest
fork ancestor's as it stood at the fork's cut (the manifest's partition heads): a fork inherits the
graph it does not rewrite, and a parent's later moves never reach it.

**When an actor moves.** Visibility follows the actor's current placement, not the space where a
row was recorded. After a move from A to B, B's members see the actor's whole private history,
including rows written while it lived in A, and A's members keep no reach unless they are
world-wide. An actor's cognition is one continuous mind; splitting it by recording space would
give B's members a partial mind and leave A's members reading an actor no longer theirs. The
policy-binding read already resolves an actor by its current `located-in`. Crossing spaces is not
supported yet ([spatial movement](../../packages/kernel/docs/spatial-movement.md)), so this fixes
the rule before it is reachable. Because the earlier history moves with the actor, cross-space
moves need a fresh security review before they ship. That review also covers open sessions: a
session keeps its participants' reach to its actor after the actor moves, because the participant
check is against the session's space, not the actor's; new and wake sessions in the old space refuse.

**The world's owner step.** A command's kernel step, forks and the birth handoff load every
actor's cognition whoever issued the command: the kernel's input has no privacy class, and its
outcome must not depend on the caller's spaces. `asWorldOwner` already raises the ceiling for that
step; it now also marks the step's world and timeline (`app.world_step`,
`app.world_step_timeline`), which reach every actor on that timeline and its fork ancestors for the
step only. `asWorldOwner` clears both when the step ends, even when it throws, and installing an
authorization clears them. They are session settings the runtime installs, trusted like the
principal and ceiling.

**Enforcement.** Each statement computes the caller's reach once
(`clockgrove.runtime_private_spaces()`, `runtime_private_actors()`, `runtime_private_timelines()`
and `runtime_private_partitions()`). The row-level security of `actor_documents` and
`actor_document_versions` (reads and inserts), `cognitive_events` (reads and appends),
`actor_beliefs`, `actor_relationships`, `cognitive_search`, `actor_policy_bindings`,
`actor_policy_retirements`, `consolidation_jobs` (actor jobs), and the private branch of
`actor_mutes` and `actor_mute_changes`, and the four partition-keyed tables test each row against
it. `runtime_actor_visible` checks one actor: for the inspector branch of
`runtime_actor_memory_reader` and the household read; `activation_perceptions` and `actor_muted`
also admit the actor's conversation participants. `read_actor_mute` and `set_actor_mute` act only
on an actor placed in the governed space they name. A new conversation session addresses an actor
placed in the session's own space, and its caller is the world's system principal, a world-wide
caller, or a member in force of that space (on a branch, its physical member); an actor placed
nowhere is addressed only by the first two. Otherwise it refuses as `conversation_not_found`. The
participant paths re-check the same rule against the session's space on each read. With a tenant
but no principal the check refuses; a role that bypasses row security, with no tenant context, is
outside it. A
hidden actor reads as absent: a document read answers 404 `document_not_found`, a household read
answers `subjective: "withheld"`, and a change set naming it refuses with `document_not_found`.
None reveals that private rows exist.

**Out of scope.** `operator_evidence` reads; `public_scene` graph and household facts; graph
claims, already gated by their source space.

## Consequences

- An operator who inspects every space needs a membership admitting `private_cognition` in each.
- Each statement on a private table walks the placements of the caller's worlds once.
- `apps/runtime/test/space-confinement.postgres.test.ts` proves the refusal through the routes and
  directly under the runtime role, the positive read in the member's own space, and world-wide
  reach. `tests/database/space-placement.sql` runs one attack per path under the runtime role:
  placement and world-wide reach through a fork, the fork cut, a branch revocation, actor mutes,
  partition-keyed rows, appends, the owner step, activation perceptions, a fork chain deeper
  than the walk, mutes cited from another space and sessions addressing another space's actor.
