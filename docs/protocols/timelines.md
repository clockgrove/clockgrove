# Timelines and forks

| Part | Location |
| --- | --- |
| Code | `packages/application/src/timeline-forks.ts`, `packages/persistence/src/postgres-timeline-forks.ts`, `packages/application/src/timeline-branches.ts` |
| Tables | `clockgrove.timelines` (`db/schema/01_tenancy.sql`), `clockgrove.fork_manifests` (`db/schema/03_journal.sql`) |
| Manifest schema version | 1 |

## Timeline kinds

- **`live`.** A world has exactly one, written at birth: the world's canonical history. Every
  reader of state, events, schedules or cognition names the timeline it reads.
- **`branch`.** A live fork with a `parent_timeline_id` and manifest. Its physical partitions
  start empty. Runtime branch routing is pending.

Branch IDs are new opaque IDs. Entity IDs (actors, objects, spaces) are the same on every timeline;
an actor address carries its `timelineId` (`packages/contracts/src/actor-address.ts`).

## Forking

`PostgreSqlTimelineForks.fork(context, request)` forks a world's live timeline. The request:

```json
{ "version": 1, "forkRequestId": "...", "tenantId": "...", "worldId": "...", "parentTimelineId": "..." }
```

- **Authority.** Forking requires a trusted live membership with `runtime:world-author` and
  a `private_cognition` ceiling for the cut's cognitive events and beliefs. Missing authority
  gives `AuthorizationRefusedError` and records nothing.
- **Who holds `runtime:world-author`.** No birth, session or command grants it. An operator adds it
  to the member's `clockgrove.world_memberships.grants`, as for `runtime:world-clock`
  ([runtime runbook](../runbooks/runtime.md)).
- **Idempotency.** The live command `trusted:fork:<forkRequestId>` records the decision and
  receipt. Tenant, world and request ID identify the branch. An exact retry returns its
  original outcome; changed bytes give `fork_request_conflict`.
- **Steps.**
  1. The barrier pauses live and reads the cut.
  2. Base snapshots are written at the cut's heads.
  3. One transaction records the allowing authority decision, the branch `timelines` row and its
     `fork_manifests` row, and commits the receipt.

  A failure at any step leaves no `active` branch. A base snapshot written before a later failure
  is an ordinary live snapshot of a committed head, and a retry reuses it.

## The barrier

The barrier is one short transaction. It locks every live partition head (`timeline_partitions`,
in `begin_command`'s order), so no command commits, and every existing perception cursor, so a
perception pass that moves a cursor waits. It reads the whole cut in one statement, one database
snapshot, then releases both. Snapshot writes and the manifest transaction run after it.

The cut's consistency rests on that one snapshot, not on the cursor locks. A partition's first
perception pass (which inserts its cursor) and an episode proposal (which writes no cursor) can
commit during the pause. They fall outside the cut, so a branch reader takes the cut from the
manifest.

- **Cut.** Every event and cognitive event committed on live before the barrier is in it; nothing
  after. A cognitive head's causing event is at or before its partition's head.
- **Bound.** Live's pause is at most the timeline policy's `forkPauseBoundMs`: 1 to 2,000 ms, the
  smallest among partitions, 2,000 ms when none declares one. `SetClockPolicy` declares it
  ([runtime world commands](runtime-world-commands.md)); a later `SetClockPolicy` without it keeps
  it. The bound is one deadline from the head lock request: each statement runs with only the time
  left (`statement_timeout`). The pause is recorded as `barrier_pause_ms`. A barrier that cannot
  lock and read within the bound rolls back, live resumes, and the fork is refused
  `fork_barrier_timeout`.
- **Recorded snapshot.** The manifest row keeps the barrier's `pg_current_snapshot()` as
  `barrier_snapshot`, so an auditor can check the cut against the journal.

## The manifest

The manifest is a JSON document. Integers are decimal strings; every list is sorted by its key
(UTF-16 code-unit order). `manifestHash` is the SHA-256 of its canonical form (`canonicalBytes`,
`packages/kernel/src/canonical.ts`). The same live state and request give the same manifest and
hash. The pause, barrier snapshot and creation time are row columns outside the document, because
they vary with load.

| Member | Content |
|---|---|
| `schemaVersion` | `1` |
| `tenantId`, `worldId`, `parentTimelineId`, `branchTimelineId`, `forkRequestId` | Identity |
| `forkSimulationTime` | The largest partition simulation time at the cut |
| `partitionHeads` | Per partition: space, head sequence, routing epoch, state revision, simulation time, state hash |
| `cognitiveHeads` | Per actor with a cognitive stream: head actor sequence, its event ID and the command it cites |
| `beliefRevisions` | Per actor: each belief's `actor_beliefs` revision |
| `perceptionCursors` | Per partition: the cursor's covered sequence, or `null` |
| `randomState` | Per partition: the named random streams (algorithm, version, state, draws), validated by `validateNamedRandomState` |
| `scheduleHashes` | Per partition: pending queue hash and each item's original scheduling command |
| `pack` | The installed pack's ID, version and content hash |
| `policyVersions` | The snapshot compatibility set (kernel and registry versions) and each partition's clock policy version |
| `baseSnapshots` | Per partition: the snapshot at the head, or the latest stored one before it when the head cannot be snapshotted (an open continuation), or none |

A world with no cognition records empty `cognitiveHeads` and `beliefRevisions`.

## Verifying a branch's physical state

`PostgreSqlBranchTimelines.verifyReplay` requires `runtime:world-inspect`. It checks the
`private_cognition` manifest hash, then replays `public_scene` from the pinned snapshot or
birth through the cut and branch events. Exact mode compares the branch head hash.
Diagnostic mode also verifies snapshot and cut hashes against replay from birth.

`materialize` requires the live space's `runtime:world-command` grant. It atomically installs
one partition's physical state, stream heads and pending queue from a snapshot at the cut.
Schedule origins remain attributed to their original commands. Concurrent retries reuse the
partition. Branches stay outside automatic clock and snapshot maintenance.

## Refusals

| Code | When |
|---|---|
| `branch_limit` | The world already holds 8 non-archived branches. Checked before the barrier and enforced by the database (`CG026`). |
| `fork_barrier_timeout` | The barrier could not finish within the bound. |
| `fork_not_live` | The parent is not the active live timeline of a ready world. |
| `fork_request_conflict` | The fork request ID was used with another request. |
| `timeline_missing` | The inspector's scope has no matching branch manifest. |
| `timeline_other_world` | The branch belongs to another world in the tenant. |
| `branch_partition_missing` | The cut has no partition in the inspector's scope. |
| `branch_base_incomplete` | The cut has no snapshot covering its head for a first write. |
| `branch_archived` | The branch is archived and refuses materialization and new commands. |
| `branch_event_limit` | The branch is at its event limit or the append would cross it. |
| `manifest_hash_mismatch` | The manifest's identity or hash fails verification. |
| `branch_base_mismatch` | The snapshot or replay disagrees with the cut. |

Every fork refusal but `fork_request_conflict` is recorded as a rejected receipt with a deny
decision whose reason code is the refusal code, so a retry gets the same refusal.

## Writers and bounds

- The forking principal writes the branch and manifest with an allowing
  `runtime:world-author` decision in the same transaction.
- A branch commits only with its manifest (a deferred constraint trigger). A timeline's parent and
  kind never change.
- A per-world advisory lock enforces the limit of 8 non-archived branches, including concurrent
  forks.
- A branch holds at most 100,000 own events. Its partitions share one event counter and admission
  lock. The append and counter move together. Exact decided receipts can still be retried.
- Manifests are immutable and `private_cognition`. They are kept until branch retention lands
  (`db/retention.json`).
