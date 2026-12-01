# Timelines and forks

**Status:** Wave 7 contract freeze (issue 527; RW-0703 and the Wave 2 §10 timeline and fork foundation)  
**Packages:** `@clockgrove/application` (`packages/application/src/timeline-forks.ts`), `@clockgrove/persistence` (`packages/persistence/src/postgres-timeline-forks.ts`)  
**Tables:** `clockgrove.timelines`, `clockgrove.fork_manifests` (migration `0096_timeline_forks.sql`)  
**Manifest schema version:** 1

## Timeline kinds

A world has exactly one `live` timeline, written at birth. Its meaning does not change: live is the world's canonical history, and every reader of a world's state, events, schedules or cognition names the timeline it reads.

A `branch` timeline is a preview timeline forked from live. It has a `parent_timeline_id` (the live timeline it was forked from) and a fork manifest. A branch has no partitions, streams, events or state of its own yet: running and hydrating a branch, branch-local events and cognition, and effect isolation belong to later Objectives. A command or reader that names a branch finds no route, so every existing reader keeps reading live.

Branch IDs are new opaque IDs. Logical entity IDs (actors, objects, spaces) are the same on every timeline; an actor address already carries its `timelineId` (`packages/contracts/src/actor-address.ts`).

## Forking

`PostgreSqlTimelineForks.fork(context, request)` forks a world's live timeline. The request is

```json
{ "version": 1, "forkRequestId": "...", "tenantId": "...", "worldId": "...", "parentTimelineId": "..." }
```

- **Authority.** The trusted context must be scoped to the live timeline, carry a world membership and the `runtime:world-author` grant. `runtime:world-command` alone never forks. A missing grant is `AuthorizationRefusedError` and records nothing.
- **Idempotency.** The fork request ID is the idempotency key. The fork is recorded as the command `trusted:fork:<forkRequestId>` (receipt and authority decision on the live timeline), and its branch ID is derived from the tenant, world and fork request ID. A retry with the same request returns the same branch and manifest, or the same refusal. The same ID with a different request is refused `fork_request_conflict`.
- **Steps.** (1) The barrier pauses live and reads the cut. (2) Base snapshots are written at the cut's heads. (3) One transaction records the allowing authority decision, the branch `timelines` row and its `fork_manifests` row, and commits the receipt. A failure at any step leaves no `active` branch. A base snapshot written before a later step fails is an ordinary live snapshot of a committed head, and a retry reuses it.

## The barrier

The barrier is one short transaction. It locks every partition head of the live timeline (`timeline_partitions`, in the order `begin_command` takes them), so no command commits, and every perception cursor, so no perception pass commits. Then it reads the whole cut in one statement, which is one database snapshot. It releases both as soon as the cut is read. Snapshot writes and the manifest transaction run after it, from the cut it read.

- **Cut.** Every event and cognitive event committed on live before the barrier is in the cut, and nothing committed after it. A cognitive head's causing event (the last event of the command it cites) is at or before its partition's head.
- **Bound.** Live's pause is at most the bound the world's timeline policy declares (`forkPauseBoundMs`, 1 to 2,000 ms; 2,000 ms when no partition declares one; the smallest among partitions applies). The pause is measured from holding the locks to releasing them and is recorded on the manifest row (`barrier_pause_ms`). A barrier that cannot take its locks, or read the cut, within the bound is abandoned: its transaction rolls back, live resumes, and the fork is refused `fork_barrier_timeout`.
- **Recorded snapshot.** The manifest row keeps the barrier's `pg_current_snapshot()` (`barrier_snapshot`), so an auditor can check the cut against the journal.

## The manifest

The manifest is a JSON document; integers are decimal strings and every list is sorted by its key (UTF-16 code-unit order). Its `manifestHash` is the SHA-256 of its canonical form (`canonicalBytes`, `packages/kernel/src/canonical.ts`). The same live state and fork request give the same manifest and hash. The pause, the barrier snapshot and the creation time are row columns outside the document, because they vary with load.

| Member | Content |
|---|---|
| `schemaVersion` | `1` |
| `tenantId`, `worldId`, `parentTimelineId`, `branchTimelineId`, `forkRequestId` | Identity |
| `forkSimulationTime` | The largest partition simulation time at the cut |
| `partitionHeads` | Per partition: space, head sequence, routing epoch, state revision, simulation time, state hash |
| `cognitiveHeads` | Per actor with a cognitive stream: head actor sequence, its event ID and the command it cites |
| `beliefRevisions` | Per actor: each belief's `actor_beliefs` revision |
| `perceptionCursors` | Per partition: the perception cursor's covered sequence, or `null` |
| `randomState` | Per partition: the named random streams (algorithm, version, state, draws), validated by `validateNamedRandomState` |
| `scheduleHashes` | Per partition: the hash of the pending schedule set (`partition_schedules`) the state document records |
| `pack` | The installed pack's ID, version and content hash |
| `policyVersions` | The snapshot compatibility set (kernel and registry versions) and each partition's clock policy version |
| `baseSnapshots` | Per partition: the snapshot at the head, or the latest stored one before it when the head cannot be snapshotted (an open continuation, or a head recorded before migration 0089), or none |

A world with no cognition records empty `cognitiveHeads` and `beliefRevisions`. Legacy worlds fork like any other.

## Refusals

| Code | When |
|---|---|
| `branch_limit` | The world already holds 8 non-archived branches. Checked before the barrier, and enforced by the database (`CG026`) |
| `fork_barrier_timeout` | The barrier could not drain within the bound |
| `fork_not_live` | The parent is not the active live timeline of a ready world |
| `fork_request_conflict` | The fork request ID was used with a different request |

Every refusal but `fork_request_conflict` is recorded as a rejected receipt with a deny decision whose reason code is the refusal code, so a retry gets the same refusal.

## Writers and bounds

- The branch `timelines` row and its `fork_manifests` row are written in one transaction by the forking principal. That transaction also records the allowing authority decision. The database admits the rows only for the session principal, citing an allowing decision this same transaction recorded (`decision.xmin`, as `0090_decision_cognition_reads.sql`) whose grants hold `runtime:world-author`. The read ceiling is never the write authority.
- A branch with a parent commits only with its manifest (a deferred constraint trigger). A timeline's parent never changes, and a fork's kind never changes.
- A world holds at most 8 non-archived branch timelines (decision: bound storage until retention lands). A trigger counts them under a per-world advisory lock, so two concurrent forks cannot both take the eighth place.
- Manifests are immutable and `private_cognition`: they name cognitive event IDs and belief revisions. They are kept until branch retention lands (`db/retention.json`).
