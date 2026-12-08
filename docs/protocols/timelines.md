# Timelines and forks

| Part | Location |
| --- | --- |
| Code | `packages/application/src/timeline-forks.ts`, `packages/persistence/src/postgres-timeline-forks.ts`, `packages/application/src/timeline-branches.ts` |
| Tables | `clockgrove.timelines` (`db/schema/01_tenancy.sql`), `clockgrove.fork_manifests` (`db/schema/03_journal.sql`) |
| Manifest schema version | 1 |

## Timeline kinds

- **`live`.** Each world's canonical history begins at birth. State, event, schedule and cognition reads carry its timeline.
- **`branch`.** A live fork records its `parent_timeline_id` and manifest. Its first authorized write materializes only the addressed partition.

Branches have opaque IDs. Actors, objects and spaces keep their IDs across timelines. Actor addresses carry `timelineId` (`packages/contracts/src/actor-address.ts`).

[Preview effects](preview.md) documents delivery receipts, recipient access and operator controls for preview simulation.

## Forking

`PostgreSqlTimelineForks.fork(context, request)` takes this live target.

```json
{ "version": 1, "forkRequestId": "...", "tenantId": "...", "worldId": "...", "parentTimelineId": "..." }
```

- **Authority.** A trusted live membership needs `runtime:world-author` and a `private_cognition`
  ceiling for cognitive events and beliefs. Missing authority raises `AuthorizationRefusedError` before recording.
- **Grant.** Only an operator assigns `runtime:world-author` in `clockgrove.world_memberships.grants`,
  like `runtime:world-clock`. [Runtime runbook](../runbooks/runtime.md)
- **Idempotency.** The live command `trusted:fork:<forkRequestId>` records the decision and receipt.
  Tenant, world and request ID identify the branch. Exact retries return the retained outcome.
  Changed bytes give `fork_request_conflict`.
- **Model budget.** The author may include a nonnegative safe integer `modelCallLimit` in the fork
  command. Its recorded manifest sets a lifetime limit across the branch’s actors and sessions.
  The default is zero. Each admitted model attempt, including a shadow or fallback route, consumes
  one unit before dispatch. Interrupted attempts remain charged. Reading a completed turn consumes
  no units. An exhausted branch returns `model_unavailable`.
- **Steps.**
  1. The barrier pauses live and reads the cut.
  2. Base snapshots are written at the cut's heads.
  3. One transaction records the allowing authority decision, the branch `timelines` row and its
     `fork_manifests` row, and commits the receipt.

  A failure at any step leaves no `active` branch. A base snapshot written before a later failure
  is an ordinary live snapshot of a committed head, and a retry reuses it.

## The barrier

One transaction locks every live partition head in `begin_command` order and every existing
perception cursor. Commands and cursor updates wait. One statement captures the cut in one
database snapshot. The barrier then releases its locks. Snapshot and manifest writes follow.

- **Cut.** The manifest includes live events and cognitive events visible to the snapshot. A
  cognitive head's causing event is at or before its partition head. First perceptions and episode
  proposals can commit during the pause. The manifest excludes subsequent commits.
- **Bound.** The smallest partition `forkPauseBoundMs` sets the deadline, from 1 through
  2,000 ms, default 2,000. Later clock updates retain the bound when omitted.
  Each statement gets the time remaining since the first lock request via `statement_timeout`.
  On timeout the transaction rolls back, live resumes and the fork returns `fork_barrier_timeout`.
  [Runtime world commands](runtime-world-commands.md)
- **Audit.** The manifest row stores the elapsed `barrier_pause_ms` and `pg_current_snapshot()`
  as `barrier_snapshot` for comparison with the journal.

## The manifest

Manifest JSON encodes integers as decimal strings and sorts lists by key in UTF-16 code-unit
order. `manifestHash` is SHA-256 over `canonicalBytes` (`packages/kernel/src/canonical.ts`).
Identical inputs produce identical hashes. The pause, database snapshot and creation time live
outside the document.

| Member | Content |
|---|---|
| `schemaVersion` | `1` |
| `tenantId`, `worldId`, `parentTimelineId`, `branchTimelineId`, `forkRequestId` | Identity |
| `forkSimulationTime` | Maximum partition time |
| `ruleBaseline` | Controls, cooldowns, depth and unsettled partitions |
| `physicalMembershipHash` | Digest of the database-derived physical command and read membership at the cut |
| `partitionHeads` | Space, route and kernel partitions, sequence, routing epoch, revision, time, parent and branch state hashes |
| `cognitiveHeads` | Actor sequence, event ID and cited command |
| `beliefRevisions` | Per actor: each belief's `actor_beliefs` revision |
| `perceptionCursors` | Per partition: the cursor's covered sequence, or `null` |
| `randomState` | Per partition: the named random streams (algorithm, version, state, draws), validated by `validateNamedRandomState` |
| `scheduleHashes` | Parent and branch queue hashes, scheduling commands, and the stream, queue and random state for reads across an incomplete snapshot |
| `pack` | Pack ID, version and hash |
| `policyVersions` | The snapshot compatibility set (kernel and registry versions) and each partition’s full clock policy and version |
| `baseSnapshots` | Per partition: the snapshot at the head, or the latest stored one before it when the head cannot be snapshotted (an open continuation), or none |

A world with no cognition records empty `cognitiveHeads` and `beliefRevisions`.

## Verifying a branch's physical state

`PostgreSqlBranchTimelines.verifyReplay` requires `runtime:world-inspect`. It checks the
`private_cognition` manifest hash and replays the physical parent cut from its snapshot or
birth. It verifies the parent and branch baseline hashes before applying branch events.
Exact mode compares the branch head hash. Diagnostic mode also replays the parent from birth.

Physical commands, scene observations and physical inspectors check fork-pinned membership,
persona and grants. Reads require current grants and both pinned and current privacy categories.
Delivery rechecks membership. Untouched partitions remain unmaterialized. Journal and flashback join the verified public parent prefix to branch events. Why resolves pinned scheduling commands and branch-local completions.
Manifest publication rechecks the barrier's membership digest. Later grants cannot expand
access. Revocation, bans and loss of a required grant or public ceiling deny access.

The first authorized write atomically installs the addressed partition's state, clock policy,
stream heads and attributed schedule queue from the cut. Concurrent retries reuse it.
Branch rules replay their suffix from the pinned head, cooldowns and controls. For unprocessed kernel events, pending firings or a held group, fork again after live settles to write that partition.
Branch clocks run physical steps and rules. Actor wakes, perception, consolidation and
automatic snapshots stay on live.

Cognitive journal, fold histories and cursors inherit manifest-pinned parent prefixes without copying rows.

## Refusals

| Code | When |
|---|---|
| `fork_membership_changed` | Physical membership changed between the barrier and manifest publication. A new request takes a fresh cut. |
| `branch_limit` | The world already holds 8 non-archived branches. Checked before the barrier and enforced by the database (`CG026`). |
| `fork_barrier_timeout` | The barrier could not finish within the bound. |
| `fork_not_live` | The parent is not the active live timeline of a ready world. |
| `fork_request_conflict` | The fork request ID was used with another request. |
| `timeline_missing` | The inspector's scope has no matching branch manifest. |
| `timeline_other_world` | The branch belongs to another world in the tenant. |
| `branch_partition_missing` | The cut has no partition in the inspector's scope. |
| `branch_base_incomplete` | The physical snapshot or settled rule baseline is missing for a first write. |
| `branch_archived` | The branch is archived and refuses materialization and new commands. |
| `branch_event_limit` | The branch is at its event limit or the append would cross it. |
| `manifest_hash_mismatch` | The manifest's identity or hash fails verification. |
| `branch_base_mismatch` | The snapshot or replay disagrees with the cut. |

Rejected fork receipts retain the decision and reason for retries, except `fork_request_conflict`.

## Writers and bounds

- The forking principal commits its `runtime:world-author` decision, branch and immutable
  `private_cognition` manifest together. A deferred constraint enforces this. Parent and kind are immutable.
- A per-world advisory lock caps active branches at 8. A shared admission lock keeps each branch's
  event counter and append atomic through 100,000 events. Decided receipts remain retryable.
- A live author calls `PostgreSqlBranchTimelines.archive` once. History remains readable until
  the world's system principal removes the branch seven days later. Each snapshot tick retires one
  expired branch atomically, skipping locked rows and moving each attempt behind waiting branches. Live fork receipts and pinned snapshots survive. A retired fork retry
  returns `timeline_missing`. [Retention](../../db/retention.json)
