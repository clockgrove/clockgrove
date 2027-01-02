# Timelines and forks

| Part | Location |
| --- | --- |
| Code | `packages/application/src/timeline-forks.ts`, `packages/persistence/src/postgres-timeline-forks.ts`, `packages/application/src/timeline-branches.ts` |
| Tables | `clockgrove.timelines` (`db/schema/01_tenancy.sql`), `clockgrove.fork_manifests` (`db/schema/03_journal.sql`) |
| Manifest schema version | 1 |

## Timeline kinds

- **`live`.** Each world's canonical history begins at birth. State, event, schedule and cognition reads carry its timeline.
- **`branch`.** A live fork records its `parent_timeline_id` and manifest. Its first authorized write materializes only the addressed partition.

Branch IDs are opaque. Actor, object and space IDs persist across timelines. Actor addresses carry `timelineId` (`packages/contracts/src/actor-address.ts`).

[Preview receipts, recipient access and controls](preview.md)

## Forking

`PostgreSqlTimelineForks.fork(context, request)` targets live.

```json
{ "version": 1, "forkRequestId": "...", "tenantId": "...", "worldId": "...", "parentTimelineId": "..." }
```

- **Authority.** A trusted live membership needs `runtime:world-author` and a `private_cognition`
  ceiling for cognitive events and beliefs. Missing authority raises `AuthorizationRefusedError` before recording.
- **Grant.** Only an operator assigns `runtime:world-author` in `clockgrove.world_memberships.grants`,
  like `runtime:world-clock`. [Runtime runbook](../runbooks/runtime.md)
- **Idempotency.** The live command `trusted:fork:<forkRequestId>` records the decision and receipt.
  Tenant, world and request ID identify the branch. Exact retries return the recorded outcome.
  Changed bytes give `fork_request_conflict`.
- **Model budget.** Authors set `modelCallLimit` (default zero). [Model admission](preview.md#model-admission)
- **Steps.**
  1. The barrier pauses live and reads the cut.
  2. Base snapshots capture the cut's heads.
  3. One transaction commits the authority decision, branch `timelines` row, `fork_manifests` row and receipt.

  Failure leaves no active branch. Retries reuse committed live base snapshots.
  A kept world refuses a copy if another player joined (`fork_player_joined`) or
  it holds a player’s brought object (`fork_player_brought`). The copy checks raw events after the last verified partition sequences against
  the running hashes. A mismatch or a failed nightly check anywhere in the world
  gives `fork_point_unavailable`. Damage within the verified prefix is detected
  by the nightly check.

## Opening an earlier point

Call `WorldClient.forkAt(credential, request, signal)` with the live browser scope,
`forkRequestId` and `journalPosition`. It posts those fields with `version: 1` to
`/v1/runtime/previews/fork` and returns just the new browser scope. An act awaiting rules becomes available once its rule pass settles. The copy
keeps the original physical heads and perceptions with the settled rule carry.

`WorldClient.copyPoint` finds the position of an act: it posts the live scope, `version: 1` and
the act's `commandId` to `/v1/runtime/previews/point`, which returns `journalPosition`.

An owner can add `"journalPosition": "123"` to a single fork. Use the positive decimal
position of a visible event on live. The whole transaction is included across places.
The town owner or private world's starter uses their live command or author membership
and public scene access. Only a scope comes back. Inspector and conversation rights stay separate.
The manifest-returning author API still requires private cognition.

`WorldClient.closeCopy` posts the live scope, `version: 1` and `branchTimelineId`
to `/v1/runtime/previews/close`. Closing archives the copy and returns its scope.
After 14 days without use, the snapshot tick or admission of another branch archives
the copy. A new journal event counts immediately. A successful look, map, journal
or other player read by any authorized reader counts for the copy alone. Refusals
do not count. Reads within one minute of recorded activity share that timestamp
to avoid rewriting it on every poll. Paired previews keep their own lifecycle.

PostgreSQL keeps transaction snapshots in `fork_points` until timeline deletion.
Opening a fork restores each changed input from its first later before-image in
`fork_row_changes`. The snapshot includes its own transaction across all places.
Later commands and background work stay out. Current membership governs access. Open the
returned branch as usual. A missing, unreadable, taken-back or incomplete point gives
`fork_point_unavailable`.

## The barrier

The barrier locks live partition heads in `begin_command` order and existing perception cursors. Commands and cursor updates wait. One statement captures the cut. Snapshot and manifest writes follow lock release.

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

Manifest JSON encodes bigint counters as decimal strings and sorts lists by UTF-16 key.
`manifestHash` is SHA-256 over `canonicalBytes`. Pause, database snapshot and creation time are stored separately.

| Member | Content |
|---|---|
| `schemaVersion` | `1` |
| `tenantId`, `worldId`, `parentTimelineId`, `branchTimelineId`, `forkRequestId` | Identity |
| `forkSimulationTime` | Maximum partition time |
| `ruleBaseline` | Controls, cooldowns, depth and unsettled partitions |
| `physicalMembershipHash` | Digest of the database-derived physical command and read membership at the cut |
| `partitionHeads` | Space, route and kernel partitions, sequence, routing epoch, revision, time, parent and branch state hashes |
| `cognitiveHeads` | Actor sequence, event ID and cited command |
| `beliefRevisions` | Each actor's belief revisions |
| `documentHeads` | Visible document IDs and versions, excluding session documents and field guides |
| `policyAdoptions` | Visible binding IDs and their retirement state |
| `perceptionCursors` | Per partition: the cursor's covered sequence, or `null` |
| `randomState` | Per partition: the named random streams (algorithm, version, state, draws), validated by `validateNamedRandomState` |
| `scheduleHashes` | Parent and branch queue hashes, scheduling commands, and the stream, queue and random state for reads across an incomplete snapshot |
| `pack` | Pack ID, version and hash |
| `policyVersions` | The snapshot compatibility set (kernel and registry versions) and each partition’s full clock policy and version |
| `baseSnapshots` | Each partition’s head snapshot, latest earlier snapshot during an open continuation, or none |

A world with no cognition records empty `cognitiveHeads` and `beliefRevisions`.

## Verifying a branch's physical state

`PostgreSqlBranchTimelines.verifyReplay` requires `runtime:world-inspect`. It checks the
`private_cognition` manifest hash and replays the physical parent cut from its snapshot or
birth. It verifies the parent and branch baseline hashes before applying branch events.
Exact mode compares head hashes. Diagnostic mode replays the parent from birth.

Physical commands, scene observations and physical inspectors check fork-pinned membership,
persona and grants. Reads require current grants and both pinned and current privacy categories.
Delivery rechecks membership. Untouched partitions remain unmaterialized. Journal and flashback join the verified public parent prefix to branch events. Why resolves pinned scheduling commands and branch-local completions.
Manifest publication rechecks the barrier's membership digest. Later grants cannot expand
access. Revocation, bans and loss of a required grant or public ceiling deny access.

First writes atomically install partition state, clock policy,
stream heads and attributed schedules from the cut. Concurrent retries reuse it.
Branch rules replay their suffix from the pinned head, cooldowns and controls. For unprocessed kernel events, pending firings or a held group, fork again after live settles to write that partition.
Branch [clocks](../world-and-play.md#time) run physical steps, rules and learned decisions. The system principal records branch
perceptions, episodes and beliefs. Actor wakes, consolidation and automatic snapshots stay on live.

Cognitive histories, document versions and policy adoptions inherit the cut. Branch-local document paths shadow inherited paths.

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
- A live author archives a branch. After seven days its world system principal retires it. Each snapshot tick claims one unlocked branch, rotating failures. Physical-only branches are deleted.
  Sessions, ledgers and other durable references retain the original records behind an irreversible retirement marker. Operational reads, writes and simulation
  replay end. Fork retries return `timeline_missing`. Authorized delivery replay and usage
  reconciliation preserve their original evidence. Live fork receipts and pinned snapshots survive.
  [Retention](../../db/retention.json)
