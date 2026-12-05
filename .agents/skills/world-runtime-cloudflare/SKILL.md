---
name: world-runtime-cloudflare
description: Rules for Clockgrove's world runtime on Cloudflare (apps/runtime). Use when designing or changing the runtime, the WorldDO, SpaceDO or ActorAgentDO owners, Workers routing, alarms, Queues, Workflows, scene WebSockets, hibernation and reconstruction, cross-space handoff, actor activation or the Cloudflare composition root.
---

# World runtime on Cloudflare

Cloudflare is the execution substrate a world's developer deploys into. It never becomes Clockgrove identity or a second canonical history.

## Read first

These win over this page.

- `apps/runtime/README.md` and `docs/runbooks/runtime.md`: the endpoint, owners, Queue lifecycle, provisioning, recovery matrix and budgets.
- `docs/runbooks/development.md`, "Runtime composition": the Cloudflare entry, portable shells and the binding manifest.
- `docs/clockgrove-cloudflare-implementation-plan.md`: §3 invariants, §4 placement and owner classes, §9 PostgreSQL authority.
- `docs/waves/clockgrove-wave-3-actor-fabric-implementation-plan.md` and `docs/adr/clockgrove-adr-management-plane-world-runtime-plane-and-shared-wallet.md`.
- `docs/protocols/runtime-world-commands.md` and `docs/protocols/realtime-projection.md`: the wire surfaces.

## Owners

| Owner | Key | Owns | Never |
| --- | --- | --- | --- |
| WorldDO | tenant, world, timeline | lifecycle, clock policy, routing epoch, partition directory, cross-space transfers | ordinary physical commands, cognition, per-object ticking |
| SpaceDO | tenant, world, timeline, space | serialized physical commands, active projection, due-work draining, scene WebSockets, interest filtering, presence | |
| ActorAgentDO | tenant, world, timeline, subject | cognition, conversation sessions, turn fibers, context assembly, model and tool calls | position, inventory, world mutation |

These are execution owners of the World Runtime Plane. The Management Plane (identity, tenancy, provisioning, money) is separate.

## Rules

- **PostgreSQL is canonical.** Durable Object storage holds only reconstructible state: routing metadata, leases, schedule indexes, connection state, cached projections.
- **Assume eviction.** Every owner rebuilds from PostgreSQL. Constructors do no canonical reads or writes. Never rely on in-memory state, a stable leader or socket identity as persona identity. `runtimeInstanceId` is diagnostic; fence with persisted routing and authority epochs.
- **Alarms wake, they do not schedule.** One alarm per owner covers many deadlines: process bounded due work, then recompute the next alarm from canonical schedule state. No timer per actor.
- **Commit before delivery.** Queues and Workflows deliver after the journal transaction and its dispatch record. Consumers verify committed batches and tolerate duplicates and reordering.
- **Use the right primitive:** a Queue for at-least-once fan-out with backpressure, a Workflow for durable multi-step processes, the owner for serialized mutation.
- **Logical identity is not placement.** An actor or object implies no resident DO, process or model call. Activate cognition on demand; cold actors are journal, snapshot and schedule data.
- **Sockets are revisioned.** Scene streams recover gaps from the last acknowledged revision; client presentation events never mutate canon.
- **The spatial index is rebuildable.** Loose-quadtree cells are epoch-scoped references behind `SpatialIndexPort`. Promote hot regions to their own partitions only after measured pressure.
- **Cross-space moves are sagas.** Prepare, accept, release and complete idempotently, with the same identity, expected revisions and attribution. A crash at any step neither duplicates nor loses the object.
- **Runtime never holds money.** It may know execution mode, entitlement epoch and a bounded credit lease, never payment details, invoices, provider customer IDs, tax or dispute state.
- **Contain the provider.** Cloudflare types stay in `apps/runtime/src/cloudflare-entry.ts`, `cloudflare-adapters.ts`, `cloudflare-adapter-types.d.ts` and `cloudflare-metrics.ts`. `scripts/cloudflare-boundaries.mjs`, run by `pnpm check`, refuses them elsewhere. Missing composition fails closed.
- **Authenticate before routing.** The Worker authenticates, then passes trusted context only over internal DO RPC. Unnamed routes fail closed.

## Validation

Run `pnpm run infra:validate` after infrastructure or runtime entry changes. `test:runtime:interleaving`, `:alarms`, `:queues`, `:workflows` and `:recovery` run owners in workerd against real PostgreSQL; prove claims there, not with mocks (`docs/runbooks/testing.md`).

## Reject

One DO per dormant object, DO storage as sole history, client-to-DO authority without application validation, a global coordinator on every mutation, unbounded alarm batches, Cloudflare IDs as durable world identity.
