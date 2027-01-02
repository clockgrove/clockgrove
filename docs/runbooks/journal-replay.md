# Journal append and replay

Application owns `Journal` and `JournalEventReader`. Persistence owns `PostgreSqlJournal`, SQL and provider client types.

See [visitor anchors](../protocols/visitor-anchors.md).

## Player erasure and journal encryption

A world without encrypted player journals can contain readable player data in immutable history. Refuse erasure before revoking access or deleting anything. Recreating a world does not erase the original.

For erasure support, encrypt player contributions with a key specific to the player and world before hashing the event. Receipts must refer to that event or reuse its ciphertext. Verify the original chain and replay the anonymous physical effects without opening the contribution. Never rewrite old events or start a replacement chain.

The request checks participation before reporting eligibility. For `CG067`, ask in the town that started the private world. For `CG066`, explain that the town or one of its private worlds predates erasure and its owner can recreate it. Neither refusal asks for confirmation. Retirement checks eligibility again under lock in case a private world was created after the question.

An offline export from a world with erasure must contain only anonymous physical consequences and encrypted contributions from birth. Verify hashes and replay without player keys. Never include keys or decrypted details, even for an export requested before erasure. Other worlds keep their existing export format. A readable copy already downloaded from such a world cannot be recalled.

### Player key storage

For sealed commands, the command journal encrypts the prepared referee and character dispatches and their late answers with the existing player key. Each field is bound to its command id and purpose. Never use the word history prefetch to recover a sealed warning. Act preparation authenticates the warning's original command and returns the saved decision to the confirming act. Deploy these readers before enabling the writers.

Deploy the sealed act preparation upgrade before switching writers. The database matches a decided sealed retry by request digest. The command owner must authenticate the envelope and check the original bytes before using the answer, rebuilding a command, checking a prerequisite or reusing a pending referee answer. A missing player key refuses the retry. Ordinary receipts still compare bytes directly.

Deploy the sealed undo upgrade before enabling encrypted writers. Undo uses the act category and, for Talk, a command-specific digest of the addressed resident. It never opens the envelope. Recording a pending referee or character answer requires the original key and matching canonical command. Utility dispatches belong to non-visitor commands.

Deploy the key table before enabling encrypted writers. Installing the table alone leaves worlds ineligible for erasure. The journal transaction must check membership and revocation before sealing, and serialize with revocation through commit. Use the player's own live command context with a category shared by their membership and caller ceiling (`public_scene` for guests or `conversation` for private contributions). Enforce the contribution's own privacy rules before opening it. Key reads and inserts lock the matching live membership for share through commit. Use a read-write transaction, even for opening a key.

`worlds.encrypted_player_journal` defaults to false. Only privileged provisioning can set it at birth. Leave it off until every writer encrypts contributions.

In a READ COMMITTED runtime transaction set the person context from the verified issuer token and call `clockgrove.request_player_erasure(tenant, town, NULL)`. Show the returned question naming the town and warning that erasure cannot be undone. On explicit confirmation, pass that exact object as the third argument in a fresh authenticated transaction. The binding prevents confirmation after an account switch. Do not store it or use it as authority. Only the signed-in player can ask for themselves. The function derives the player from that session and calls `clockgrove.begin_player_erasure` with definer rights. Runtime cannot call retirement directly. The pending UUID is internal and does not certify completion. The database follows the town's guest claim in either direction and includes every kept world started there, even after a player leaves. A world without encrypted player journals anywhere in the family stops the transaction before retirement. Roll back the whole request on error.

The family operation revokes memberships across timelines, waits for key users, destroys the keys, removes private play records and requests moderation cleanup. It clears history (including undo images and discarded rows), attempt words, waiting acts, reports, hints, earlier maps, turn preferences, feed progress, mutes in both directions and news registrations. It preserves physical rulings.

The same commit records unfinished work in `clockgrove.pending_player_erasures`. The returned UUID identifies that work through retries by the signed-in player. Only privileged cleanup can read the row. Each retry refreshes `deferred` from moderation evidence still retained for either original identity, even after unlinking. Reversing a moderator removal clears the ban while keeping the pending player's membership revoked. Keep the claim and family links through the first commit. Calling the inner `retire_player_journal` alone leaves admission open.

Use READ COMMITTED for membership writes in eligible worlds. After waiting for the admission locks, inserts and reactivations check the town's pending requests, even for a private world. Preserve the pending row across interruptions. Drain outstanding play and delivery work and clean all other stores before deleting that row with the final receipt. The admission guard alone cannot stop unrelated readers or work already in flight. Keep encrypted births and public requests disabled until the complete path is installed.

Keep the wrapped key in `clockgrove.player_journal_keys` only. Timeline forks, undo and receipts must never copy it. Keep its wrapping key available while any row names it. After cutting off access and draining outstanding uses, privileged cleanup deletes the player's key row in each affected world. Opening old ciphertext must never create a replacement key.

## Canonical transaction

`Journal.execute()` runs one short transaction with tenant, principal and privacy installed by transaction-local `set_config`. Each request carries an allow or deny `authorityDecision` without the database-assigned `decidedAt`.

World provisioning and runtime no-op share two functions through `clockgrove.execute_journal`.

| Function | Does |
| --- | --- |
| `clockgrove.begin_command` | Validates request and decision (`JournalAuthorityDecisionMismatchError`, `JournalRouteNotFoundError`). Creates or locks the receipt and compares bytes; a decided command returns `{status: 'decided', result}`. Records the decision; a deny rejects the receipt and stops. Locks partition then stream heads in lexical order, checks expected revisions, returns `{status: 'begun', aggregate}`. One open command per transaction. |
| `clockgrove.append_command` | Requires drafts inside the decision and lock set. Allocates sequences, appends version-2 events, writes partition state, schedules, continuation and dispatch intent, and commits the receipt. |
| `clockgrove.commit_place_batch` | `PostgreSqlPlaceJournal`'s batch: fences generation, head, the stored state's hashes, policy, learned versions, visitors reached (`CG040`), checks callers once (`CG041`: alone), writes sets; rule controls lock the world. |

No model, MCP, R2, Queue, telemetry or network call runs inside a transaction. External effects exist only as outbox intent. The adapter commits before best-effort notification.

Event payloads are immutable. Stream sequence orders one stream, partition sequence one partition ([merged](../protocols/places.md#reading-them-back)); journal position orders ingestion, not causality.

## World commands

`executeWorldCommand` (application) runs a kernel command through `PostgreSqlWorldCommandJournal` in one transaction: `begin_command` with `aggregate: true`, one synchronous `executeWorldKernel` call, `append_command`, COMMIT. No I/O runs under locks. Pack behavior, read beforehand, must match the installed pack (`WorldBehaviorMismatchError`).

- **Live state:** one hashed header document per partition (`clockgrove.partition_states`), one row per thing (`clockgrove.partition_state_rows`) and pending `clockgrove.partition_schedules` rows. Commands write changed rows. A reader verifies the document hash, the state hash (`worldStateHashMatches`), the revision, each row's item hash and the queue hash, else `PartitionStateIntegrityError`.
- **Private cognition** is never in the document or its hash; see [private cognition records](database.md#private-cognition-records). The world command reads it as the world owner.
- **Revision:** `expected.partitionRevision` is checked against the locked state's kernel revision. The journal `head_sequence` stays internal.
- **Events:** each kernel event becomes one `public_scene` journal event of the same type, ID `<commandId>:event:<index>`, payload `{kernelEvent: <canonical node>}`.
- **Outbox:** a committed command with events writes one `pending` `world-reactions` dispatch, ID `<commandId>:dispatch:world-reactions`. Refusals, denials, retries and faults write none.
- **Schedules:** the new queue is diffed against the locked rows; left or changed rows become `done`, new or changed ones are inserted `pending`.
- **Outcomes:** a kernel refusal commits a rejected receipt with `{status: 'refused', refusal}`. A stale expected revision raises `JournalRevisionConflictError` and writes no receipt. An existing event ID is `JournalEventIdCollisionError` (`CG010`, or `23505` on a concurrent insert).
- **Trusted IDs:** a client command ID starting `trusted:` is refused (`TrustedCommandIdRefusedError`) before any read or write. Each decision ID is `authority:<commandId>`, so a retry derives the same one.
- **Fault points** (tests only) run after each stage (`after-receipt` through `after-state`), `before-commit`, and as response loss after COMMIT.

### Timeline clock policy journal

`PauseWorld`, `ResumeWorld` and `SetClockPolicy` commit the receipt, decision, `ClockPolicyChanged` event and new policy together, leaving physical state, revision, schedules and random state unchanged. `TimelineClockPolicy` semantics are in the [command protocol](../protocols/runtime-world-commands.md#timeline-clock-controls). Trusted physical commits check the policy version, so an advance computed under a superseded policy cannot commit. `continueWorldCommand` does not unpause the [clock](../world-and-play.md#time).

**Transaction bounds.** `PostgreSqlWorldCommandJournal` sets these transaction-locally (defaults in `WORLD_COMMAND_TIMEOUTS`; tests pass shorter ones):

| Setting | Value | Failure |
| --- | --- | --- |
| `lock_timeout` | 3 s | `JournalTimeoutError('lock')`, `55P03`, retryable |
| `statement_timeout` | 10 s | `JournalTimeoutError('statement')`, `57014` |
| `idle_in_transaction_session_timeout` | 30 s | `JournalTimeoutError('idle')`; session ends (`25P03`), nothing commits |

The kernel call runs while the transaction is idle, so the idle bound (the Workers 30 s CPU limit) caps how long it holds locks. A connection failure after an over-long kernel step also maps to `JournalTimeoutError('idle')`.

**Continuations.** A kernel result with `complete: false` commits its chunk and stores the continuation, with the next chunk's ID `trusted:continue:<originCommandId>:<n>`, or `…:<n>/<line>` once an undo brought it back. While open, the partition accepts only that chunk (`WorldContinuationPendingError`). Each chunk derives every byte from the stored record, so a retry returns the stored outcome.

**Clearing a blocked continuation.** If the kernel refuses a chunk, its rejected receipt commits and the continuation stays open. Every later `advanceDueWork` returns `refused` with that stored outcome, and the partition accepts no other command.

1. Read the refusal from the rejected receipt:

   ```sql
   SELECT state.continuation_command_id, receipt.status, receipt.result->'value'->'refusal'
     FROM clockgrove.partition_states AS state
     JOIN clockgrove.command_receipts AS receipt
       ON receipt.tenant_id = state.tenant_id AND receipt.command_id = state.continuation_command_id
    WHERE state.tenant_id = :'tenant' AND state.timeline_id = :'timeline'
      AND state.partition_id = :'partition';
   ```

2. Fix the cause, such as a behavior pack that changed under the open chain. The state stays at the last committed chunk, a complete kernel state; only the rest of the origin command is lost.
3. As the migrator, clear the three continuation columns, guarded by the blocked chunk ID:

   ```sql
   BEGIN;
   SET LOCAL ROLE clockgrove_migrator;
   UPDATE clockgrove.partition_states
      SET continuation = NULL, continuation_hash = NULL, continuation_command_id = NULL,
          updated_at = statement_timestamp()
    WHERE tenant_id = :'tenant' AND timeline_id = :'timeline' AND partition_id = :'partition'
      AND continuation_command_id = :'blocked_chunk_id';
   COMMIT;
   ```

   The document, its hash and the schedule rows are untouched. The next `advanceDueWork` issues a fresh trusted advance.

**Due work.** `PostgreSqlDueWorkReader` answers `pendingWork` (earliest pending `due_at`, open continuation) and `dueSchedules`. `advanceDueWork` first runs an open continuation's chunks. Then, while a schedule is due by `through`, it issues one trusted `world.advance`:

ID `trusted:advance:<timelineId>:<partitionId>:<revision>:<targetTime>`, expected revision `<revision>`, budget `DUE_WORK_ADVANCE_BUDGET` (16 inputs, 409,600 events). A stale revision re-reads and retries; trusted IDs make a retry append nothing twice.

## Dispatch delivery

`sweepDispatches` (`packages/application/src/dispatch.ts`) claims one tenant channel's due rows under RLS and publishes each as a `QueueEnvelope` with `messageId = dispatchId` and `attemptHint = attempt`. It settles each:

- `delivered` when the publish succeeds;
- `failed` at once when `classify` calls the error permanent, or when the attempt reaches `maxAttempts`;
- otherwise `retry`, after `retryAfterMs` doubled per attempt and capped at `maxRetryAfterMs` (default one day).

It repeats until nothing is due.

`DispatchHintNotifier`, the journals' `notifier`, wakes the sweep after a commit with events. A lost hint costs latency only.

Delivery is at least once. Concurrent sweeps claim disjoint rows. After a crash between publish and settle, the lease expires and the next sweep republishes with the same `messageId`; consumers dedupe on it. A holder whose lease was reclaimed cannot settle.

`apps/runtime/test/dispatch-delivery.postgres.test.ts` proves these with a fake publisher.

## Idempotency, conflicts, and failure semantics

A receipt is scoped by tenant and command ID. It keeps the SHA-256 digest of the canonical command. Ordinary receipts store the exact bytes. Visitor commands in an encrypted world store an authenticated envelope in `command_bytes` and set the immutable `command_sealed` flag. Deploy this schema before supplying the keyring to writers. Earlier versions of `begin_command` ignore the envelope.

In an encrypted world, visitor batches return CG041 so the owner runs each act through the single-command writer. A denied caller without key access leaves only the request digest for command content, with an empty sealed byte field. A matching denied retry gets the current denial and cannot recover an earlier answer. Retirement releases family locks before waiting on a busy membership and rechecks the family after the wait.

Concurrent sealed attempts serialize before generating the envelope. On retry, compare the digest and authenticate the original bytes under the player's world key and command ID. A different request fails with `CommandIdempotencyInvariantError`. A missing or replaced key prevents recovery of both command and response. Never generate a new key for an existing receipt. Expected values are checked only after head locking.

A denial commits a `rejected` receipt with its deny decision. An exact retry of a decided command returns the stored outcome and inserts no decision. `PostgreSqlJournal.storedOutcome` (the optional `JournalOutcomeReader` port) reads it without deciding; the runtime gateway calls it before authorization. Revision conflicts and infrastructure failures roll back receipt, decision, events and dispatches together and stay retryable; no path writes a `failed` receipt.

Crash contract:

- before commit, every change rolls back;
- after commit but before reply, an exact retry returns the stored response with no new event or dispatch;
- a lost post-commit hint leaves pending dispatches for the next sweep.

## Payload hashes, the event registry and verified appends

`computePayloadHash(payload)` is `sha256:` plus the lowercase hex SHA-256 of `canonicalBytes(payload)`. Every stored `payloadHash` is this value.

`JOURNAL_EVENT_REGISTRY` (`packages/application/src/event-registry.ts`) lists every `(type, schemaVersion)` pair the repository appends. Shared-journal types are at version 2; private cognitive types are at their own versions. `resolveEventType` tells an unknown type from a known type at an unknown version.

`verifyJournalRequest(request, registry)` checks every draft without side effects. It throws `JournalDraftRefusedError` (with `reason` and `eventId`) for the first refused draft, so nothing is written:

| `reason` | Cause |
| --- | --- |
| `unknown-event-type` | Type not in the registry |
| `unknown-event-version` | Type registered, but not at this `schemaVersion` |
| `payload-not-json-stable` | Canonical bytes change after a JSON round trip (`bigint`, `Map`, `Set`, unencodable values) |
| `payload-hash-mismatch` | `payloadHash` differs from `computePayloadHash(payload)` |

`VerifiedJournal` wraps a `Journal` and applies the check before delegating; the runtime space owner uses it. World provisioning verifies each stage request when it builds it.

## Range reads

`JournalRangeReader` serves `readStream({tenantId, timelineId, streamId}, range?)` and `readPartition({tenantId, timelineId, partitionId}, range?)`. `range` is an inclusive `{from?, to?}`, defaulting to 1 through the head. Events are decoded and checked against the registry and `computePayloadHash`. A read returns the whole range or throws `JournalReadIntegrityError` with `reason`:

| `reason` | Cause |
| --- | --- |
| `sequence-gap` | A sequence number is missing, duplicated or out of order, including a missing tail |
| `payload-hash-mismatch` | A stored payload does not match its `payloadHash` |
| `unknown-event-type`, `unknown-event-version` | The event is not in the registry |
| `malformed-event` | The bytes do not decode, or the event is outside the scope |

`PostgreSqlJournalRangeSource` reads under RLS, so events hidden by the privacy ceiling make the range fail with `sequence-gap`.

## Snapshots

A snapshot is a verified copy of one partition's state and pending schedules at a committed head. It only accelerates replay; nothing writes it back.

- **Create:** `createPartitionSnapshot(authorization, scope, ports)`, outside any journal transaction. `PostgreSqlSnapshotStore.readCommitted` reads in one repeatable-read transaction. An open continuation is `SnapshotNotQuiescentError`; retry later. It is stored as one `public_scene` artifact (`<snapshotId>:artifact:<compatibility>`, the first 16 hex digits of the compatibility hash) indexed by a `snapshots` row. Both IDs derive from the covered head, so a retry yields one artifact and one row.
- **Restore:** `loadPartitionSnapshot(authorization, ref, packContentHash, ports)` checks the artifact hash (`ArtifactIntegrityError`), format and document hashes (`SnapshotIntegrityError`), the row against the content (`row-mismatch`) and pack compatibility (`SnapshotIncompatibleError`). It never falls back to another snapshot. `replayToSequence` and `verifyPartitionReplay` start only from a snapshot whose row names the current compatibility set (`isSnapshotCompatible`) and pass over others silently.
- **Scheduled job:** `sweepPartitionSnapshots` verifies each due partition with `verifyPartitionReplay` in `exact` mode, then snapshots exactly the verified head (`maintainPartitionSnapshot`). A verification failure writes no snapshot. Cadence and bounds are in [runtime.md](runtime.md#scheduled-snapshots-and-verification-replay) and [the database runbook](database.md#deploying-a-kernel-registry-change).

The format is v1 (`packages/application/src/snapshots.ts`), pinned by the golden `packages/application/test/goldens/partition-snapshot-v1.json`; changing the bytes needs a new version. `requireSnapshotCompatibility` compares codec, document version, canonical encoding, random contract, kernel registry hash and pack content hash. No code hash is included, so a deploy alone never invalidates snapshots.

## Causal inspector

`inspectCommand(authorization, commandId, ports)` reads one command's causal chain and writes nothing. Operators reach it through `POST /v1/runtime/causal-chain` ([runtime runbook](runtime.md#causal-chain-inspector)); there is no CLI.

- **View:** the receipt (without event IDs), the decision, the events, the schedule rows it scheduled or consumed, its dispatches, and `links`. `links.parents` are the declared cause and the commands that scheduled rows this one consumed. `links.children` are the commands that consumed rows it scheduled, and its continuation chunks, found by trusted ID.
- **Reads:** events come only through `JournalRangeReader.readPartition` under the caller's principal and must equal the receipt's `committedEventIds` (`InspectionIntegrityError("events")`).
- **Decision traces:** under `public_scene`, `decisionTraces` is `{ status: "available", drafts }` (the kernel `routine` drafts; decode with `decodeCanonicalNode`) or `{ status: "unavailable" }`. Corruption raises `InspectionIntegrityError("traces")`.
- **Projection link:** under `public_scene`, `projection` holds the revision and state hash at the command's last event. With `{ verifyProjection: ports }`, `replayToSequence` replays to that event; `replay.verified` is false when the hashes differ.
- **Authorization:** each call installs the caller's principal; nothing is cached. Another tenant's command and an unknown ID give the same `InspectedCommandNotFoundError`. Without `public_scene` the caller sees only the receipt identity and the decision.
- **Evidence classes:** `COMMAND_VIEW_EVIDENCE` labels parts `canonical`, `derived` or `operational`.
- **Other entry points** take a `{ scope }` and answer an unknown, out-of-scope or unreadable entry as not found: `inspectEvent` (`CausalEventView`, `InspectedEventNotFoundError`) and `inspectSchedule` (`CausalScheduleView`, needs `public_scene`, `InspectedScheduleNotFoundError`). There is no event-to-event cause; `causationId` is the command's.

**Flashbacks** use the same parts: one `flashbackEvidence` access, then a bounded `replayPartition` ([observation protocol](../protocols/living-yard-observation.md#flashback)).

## Replay and acceleration metadata

Partition replay (`packages/application/src/partition-replay.ts`) decodes `event_bytes` in journal-position order with `decodeEventBytes` (v2 only).

- `replayBirth` calls `readBirth` and `reconstructBirthState`, requiring the stored `seedProjectionHash` or throwing `ReplayIntegrityError("birth")`.
- `replayPartition` pages through subsequent events (2,000/page), skipping provisioning and folding kernel events with `replayWorldEvents`. Domain refusal raises `ReplayIntegrityError("replay-threw")`, premature end `ReplayIntegrityError("truncated")`. Range-read errors propagate.
- Replay, rule recovery and scene history apply `visitor.referee` effects (`{effect, outcome}`) without model calls. Null transitions restore simulation time at unchanged revision. Changed marks use `visitor.use` sound under visibility rules, retaining the referee event ID and `visitor.referee` cue reference.
- Replay adds [brought things](../protocols/player-media.md#bringing-it-into-the-world), minus [deleted](../protocols/player-media.md#deleting-it).

`verifyPartitionReplay(authorization, scope, mode, ports)` reads the committed target once and replays from birth and the latest snapshot. During full replay, `diagnostic` also checks each snapshot’s `state_hash`. Differences yield `verified: false` and `mismatches` (`full-vs-live`, `snapshot-vs-live`, `checkpoint:<snapshotId>`). Corrupt births, events or snapshots raise typed errors.

## Replay bundle

`packages/application/src/replay-bundle.ts` exports one partition’s public PostgreSQL events for offline verification. v1 is hashed and **unsigned**.

- **Format v1:** canonical bytes of `{ kind: "clockgrove.replay-bundle", version: 1, manifest, birth, events, takenBack }`; `takenBack` lists the stretches an [undo](../protocols/undo.md) left out. The manifest records scope, head, compatibility set, privacy classes, expected final state hash and per-section SHA-256. Its hash identifies the bundle. Only bundle bytes vary across databases, never the final state hash.
- **Export:** `exportReplayBundle(authorization, scope, ports)` is read-only under caller authorization. Gaps from privacy ceilings prevent verification.
- **Verify:** `verifyReplayBundle(bytes, { decodeResource })` checks format, section hashes and compatibility, replays over in-memory ports, and requires the final hash and privacy classes. Failures are `ReplayBundleIntegrityError` (`malformed`, `section-hash`, `final-state`, `privacy`) or `ReplayBundleIncompatibleError(field)`.
- **Authenticity:** a hash proves integrity, not origin. Compare `finalStateHash` with an independent reference, such as the golden.

## World birth events

World provisioning commits through `clockgrove.execute_journal`, in order:

| Event | Stage |
| --- | --- |
| `WorldGenesisCreated` | the genesis command ID |
| `WorldSeedCommandApplied` (one per seed command) | the seed command ID |
| `WorldProjectionVerified` | `<genesisCommandId>:projection-verified` |
| `WorldReady` | `<genesisCommandId>:world-ready` |

Each command ID is `trusted:world-provisioning:<stage>` and its event ID `<command ID>:event`; the runtime gateway refuses client IDs starting `trusted:`. All four go to the first declared space's partition, privacy `public_scene`, with no dispatches. Each stage is its own transaction, so a retried stage returns its stored receipt. `WorldReady` also writes the first partition state; a world without it is not ready.

## Evidence commands

From the repository root:

```bash
pnpm run test:db
pnpm run test:replay
pnpm run db:verify
```

Journal parity (`apps/runtime/test/journal-parity.ts`) runs committed scenarios with each kernel call sent through `executeWorldCommand` against PostgreSQL. It checks state hash, random state, schedules, event stream, replay and each step's outcome against the golden (or the pure run, for long runs).

- `pnpm run test:db` runs three scenarios plus the negative controls (a corrupted projection byte, a dropped schedule row, and the snapshot and bundle controls above).
- `pnpm test:long-run` runs every scenario in `SCENARIOS` (`apps/runtime/test/journal-long-runs.ts`) and the `LONG_RUNS` (30-day and one-year runs).
- `test:db` fails when a scenario under `worlds/<pack>/scenarios/` is neither in `SCENARIOS` nor in `SCENARIO_EXCLUSIONS`.

The [rule projection](../protocols/rules.md#physical-rule-replay) reads private positions without content.
