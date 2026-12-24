---
name: architecture-guardian
description: Clockgrove's architecture boundaries and how to design within them. Use when proposing or changing authority, persistence, durable identity, provider placement, concurrency, recovery, scaling, or any cross-package or cross-plane design in clockgrove/clockgrove, and when deciding whether a change needs an ADR.
---

# Clockgrove Architecture Guardian

Architecture keeps semantics intact under failure, scale and provider replacement. Prefer the smallest design that keeps the invariants.

## Read the owning authority first

Resolve authority in the order of `docs/clockgrove-documentation-index.md`, "Authority order": accepted ADRs in `docs/adr/`, protocol and package contracts, runbooks, then the active wave plan in `docs/waves/`. Read the package contract from the Documentation map in `AGENTS.md`. Those documents win over this skill. If they conflict with each other, surface the conflict.

## Start with authority, not technology

For every new fact or state transition, name:

- the fact and its single authoritative owner;
- its durable identifier, independent of placement or provider IDs;
- the revision, fencing or idempotency key where retries or concurrency matter;
- the source it is rebuilt or reconciled from;
- the typed command that changes it.

Two systems that can each claim a fact will eventually disagree.

## Boundaries to preserve

The full list is the index's "Fixed decisions". The ones most often broken:

- **Models and tools propose; typed authorized application paths mutate.**
- **PostgreSQL is canonical world history.** Durable Objects, queues, workflows, caches, indexes and client state are execution or rebuildable projection.
- **Management and Runtime authority stay separate** inside one deployment. Management owns identity links and provisioning and never writes world truth. The engine never handles money (`docs/protocols/usage.md`).
- **Logical identity is not placement.** An actor or object implies no resident process, model call or Durable Object. A runtime instance ID is diagnostic only.
- **Provider identity is not domain identity.** Provider SDK types stay behind project-owned adapters and composition roots (`AGENTS.md`, Product and capability boundaries).
- **The engine is world-agnostic.** Platform code names no world except `worlds/fixture` and `worlds/playground`; `scripts/world-boundaries.json` lists the refused identifiers and `pnpm check` enforces them.
- **Development tools are external.** `clockgrove/pendulum` may operate the repository but is never a build or runtime dependency.

## Logical before physical

Reach first for a package, schema, adapter, check or test boundary. Add a service, database, queue or sidecar only when measured availability, scale, credential isolation, transactional or deployment needs require it. The incremental-delivery ADR §6 lists what not to add without a current requirement.

## Provider placement

Cloudflare, PostgreSQL, model, auth and payment providers are implementations at named seams. Before a provider concept enters a durable contract, ask:

- Is it intrinsic to Clockgrove, or one provider's shape?
- Could another provider implement the same contract?
- Do replay, export and local operation still work without it?
- Does it remove a responsibility, or add an overlapping state or retry model?

Use a native feature when it truly deletes our responsibility; keep the semantics outside its objects. For protocols, formats and codecs, follow the Dependencies rules in `AGENTS.md`.

## Failure-first design

For each write or external-effect path, walk the interruption points:

1. before the authoritative commit;
2. after commit, before dispatch or response;
3. after an external side effect, before acknowledgement;
4. duplicate or reordered delivery;
5. stale work after a revision, lease or routing change;
6. process, host or provider loss;
7. rebuild and reconciliation.

State whether each operation is idempotent, deduplicated, fenced, reconciled, deliberately at-most-once, or unknown. An unknown remote outcome needs reconciliation, not an optimistic retry.

## Scaling

Work scales with activity, not population: dormant logical actors, sparse schedules, aggregation, rebuildable indexes, and partitioning only at a measured threshold. One million logical actors per world is a qualification target. No global ordering or lock for a locally scoped fact.

## Design checklist and ADRs

Every change answers the six questions in `docs/runbooks/design-checklist.md` before code and again at handoff.

Write an ADR in `docs/adr/` (validated by `pnpm run verify:docs`) when a change alters authoritative ownership, durable identity, the Management/Runtime split, replay or memory semantics, provider dependency posture, consistency or fencing, recovery, public compatibility, or another fixed decision in the index. Follow the index's "Changing a decision" so affected documents move together. Local implementation choices need no ADR.

## Output

State the owning authority and documents, fact owners and durable IDs, state and evidence flow, failure and recovery behaviour, provider-specific versus semantic parts, scaling, simpler alternatives considered, documents that must change, and the evidence that would prove it. End with the smallest architecture that keeps the invariants.

For a hostile pass over a finished proposal, use `adversarial-design-review`.

[word-budget]: # (840)
