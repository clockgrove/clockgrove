# Runtime world commands

`POST /v1/runtime/commands` submits commands including [visitor actions](visitor-anchors.md) through the Worker
to the SpaceDO of the addressed [place](places.md). PostgreSQL owns commit authority.
Native memory and SQLite hold only recoverable projection state.

## Preview a visitor act

`WorldClient.previewVisitor(access, action)` sends the same visitor envelope to
`POST /v1/runtime/visitors/preview`. The answer at stored time is `accepted`,
`confirm` or `refused` in `status`. The last two include only `refusal.code` and
`refusal.reason`. For a skill test, send `kind: "try"`, the game ID, the actual
result, the carried command type and its action fields. Even a miss can be accepted.

Ask for `revision: "stored"` at `/v1/runtime/visitors/state` with `remember: false` to read the revision without catch-up.
The check uses the caller's command grant and current persona. It runs no clock,
external text judge or referee, records no receipt and grants no confirmation.
Submission checks again and may face a different world or further text screening.

Preview and submission append the perceived cause to a refusal reason when the act
became impossible since the visitor last looked. Checking does not advance the look
or acknowledge unread events. A new look starts the comparison again.

A refused act in the dark can suggest lighting a recognizable light in the
visitor's own inventory. The client exports `livingRefusalCodes` and marks an
unrecognized code with `unknownCode: true`, preserving the code and reason.

For submitted acts, the owner can read `projectionDelta.refusal` on the command
receipt for the act, code and rule name, including confirmation warnings.
The delta keeps the deciding game rule ID or mobility diagnostic alongside it.
The authority decision records the mobility bindings and versions. Sealed
orders and standing instructions keep each refused act in the settling receipt's
`projectionDelta.refusals` with the actor and game or instruction cause.
Conflict probes do not count as acts.
Only the player explanation goes into the refusal reason.

## Request

Send a Bearer session credential and a strict JSON envelope:

| Field | Value |
| --- | --- |
| `schemaVersion` | `1` |
| `tenantId`, `worldId`, `timelineId`, `spaceId` | Opaque `RuntimeScope` IDs |
| `routingEpoch`, `authorityEpoch` | Nonnegative decimal strings |
| `command` | `encodeCanonicalNode(CommandEnvelope)` |

Target the outer world scope. Unknown fields and `trusted:` command IDs are refused.
Caller attribution and context confer no authority. Only authorized proposals speak
as the conversation's actor: `social.tell`, `social.teach`, `social.demonstrate`, `social.lead`, `social.invite`, `social.follow`, `social.wait`, `social.refuse`, `social.promise`, `social.promise-keep`, and `social.promise-break`. Raw envelopes and [visitor-bound trades](../../packages/domain/docs/trades.md#visitor-offers) are refused.
[Tell command and evidence](../../packages/kernel/docs/tell.md)

## Route names and epochs

Undecided commands require `routingEpoch` and `authorityEpoch` to match the partition's durable
`routing_epoch`, fencing routes and writers. Owner generation fences stale incarnations
([autonomous alarm bounds](#autonomous-alarm-bounds)).

Durable Objects are named by `stableRuntimeRouteName`: `v1-<kind>-<SHA-256 hex>` over
`ROUTE_VERSION` (`clockgrove-route-v1`), the kind and the length-framed IDs. Clients never see or
supply these names. Every call site names its object through `runtimeRouteName`, and golden route
vectors pin the derivation. Full policy: [runtime runbook](../runbooks/runtime.md#route-name-version-policy).

- Changing `ROUTE_VERSION`, the `v1-` prefix or a kind's ID tuple renames objects. New instances
  rehydrate from PostgreSQL; old-name storage is rebuildable state.
- Every owner entry point that can claim or commit recomputes its name and refuses a mismatch
  (`RuntimeRouteKeyMismatchError`), even from a leftover alarm.
- Owner generation lets at most one SpaceDO incarnation of either name commit at a time. Deploy a
  version bump as one non-gradual deployment.
- After a rename, a running world's clock advances only when its new SpaceDO is next reached by a
  command or catch-up. The bump must wake every ready partition or record the maintainer's
  acceptance of that stall.

## Rule controls

`DisableRule` and `EnableRule` accept `{ schemaVersion: 1, ruleId? }` in the same command envelope.
Omit `ruleId` to set the world timeline's switch for all partitions. Supply a namespaced rule ID
to change that rule's setting. World-wide disable takes precedence over per-rule settings.

Both commands require committed world participation and `runtime:world-operate`. They can run
while the clock is paused or a continuation is pending. They commit one `RuleControlChanged`
event with `{ ruleId: string | null, enabled: boolean }`. An exact retry returns the original
receipt. The command keeps the physical state hash, revision, schedules and continuation.
See [execution controls](rules.md#execution-controls) for the effect on firings.

For a pack [ecology envelope control](../../packages/world-pack-sdk/docs/ecology-envelopes.md#control-declarations-and-window-evaluation),
pass its declared `controls[measure]` rule ID. The switch neither changes the envelope nor repairs
an out-of-envelope measurement, which stays reportable.

## Private holdings

`ReadHoldings` accepts `{ schemaVersion: 1 }` in the same command envelope and requires
the world's owner (role `owner`, never an actor or system identity) with `runtime:world-inspect` and the
`operator_evidence` ceiling. Its result's `value.holdings` lists every deck of
[private holdings](../../packages/domain/docs/private-holdings.md) with its hands and pile, by piece
`id` and `name`. It settles no game or hand, commits one `HoldingsRead` event naming who read
them, and works while the world is paused. The receipt keeps the revision read, never the holdings.

Every request, a repeated one too, is authorized before any stored answer is looked up; a refusal is not
stored. A repeat reads the holdings afresh and commits its own `HoldingsRead` under a new
command ID; the answer has that reading's revision and event.

## Timeline clock controls

These use the same `CommandEnvelope` transport, encoded with `encodeCanonicalNode`
(bigints included):

| Command type | Payload |
| --- | --- |
| `PauseWorld` | `{ schemaVersion: 1 }` |
| `ResumeWorld` | `{ schemaVersion: 1 }` |
| `SetClockPolicy` | `{ schemaVersion: 1, simulationMillisecondsPerWallMillisecond, catchUpCapMs, forkPauseBoundMs?, slowestSpeedPercent? }` |

| Field | Range |
| --- | --- |
| `simulationMillisecondsPerWallMillisecond` | Integer, 1 to 1,000,000 |
| `catchUpCapMs` | Positive signed-64-bit bigint, simulation ms (max 9223372036854775807) |
| `forkPauseBoundMs` | Optional integer, 1 to 2,000: the longest a fork barrier may pause this timeline ([timelines](timelines.md)). Absent means 2,000; a later `SetClockPolicy` without it keeps the current bound. |

Invalid payloads get `400 invalid_world_command`. A committed `WorldCommandResult` carries the
committed `clockPolicy` in `value`. Clock controls follow the same readiness, epoch and retry rules
as physical commands. They need committed world participation and `runtime:world-clock`;
`runtime:world-command` alone is refused `runtime-grant-missing`.

The policy (`TimelineClockPolicy`) has `schemaVersion`, `version`, `running`, `simulationAnchor`,
`wallAnchor` (server Unix time), `simulationMillisecondsPerWallMillisecond`, `catchUpCapMs`,
optional `forkPauseBoundMs`, `slowestSpeedPercent`, `pace` and `slowed` ([slowed places](#a-place-that-cant-keep-up)), `time` and `wait` ([time with play](time-with-play.md)). Anchors and cap are bigint milliseconds. While running, the earned
target is `simulationAnchor + max(0, now - wallAnchor) * simulationMillisecondsPerWallMillisecond`.

- A ready world starts paused, with the speed of its `GenesisClockPolicy` and a cap of 86,400,000
  simulation ms.
- The first `ResumeWorld` anchors current simulation time to server wall time; it does not accrue
  time since the pack's `wallEpoch`.
- `PauseWorld` keeps earned time and pending work, and stops autonomous advance once admitted work
  finishes. `ResumeWorld` continues the mapping without losing backlog.
- `SetClockPolicy` keeps time earned at the old speed before anchoring the new one.
- Each activation admits at most `catchUpCapMs` of new earned horizon. Admission does not change
  physical state or its revision. Unused horizon and backlog survive sleep, restart and local loss.
  The cap does not bound the committed `simulationTime` delta.
- A paused policy admits nothing. Viewer presence never changes speed.

`ResumeWorld` changes the clock's running state; it is not the continuation-resume operation, which
runs an accepted command's next chunk.

Clock commands atomically commit a receipt, authority decision, `ClockPolicyChanged` event and the
new policy. World hash, kernel revision, schedule queue and random state are unchanged. An
exact retry returns the stored result. The policy version fences autonomous commits, so a superseded
version cannot commit. Corrupt stored policy is `durable_state_corrupt`.

Autonomous advance needs no live client session. It acts as the world's system principal
`system:world:<worldId>`, created with the world and never a member, with no roles, grants or
persona. Its commands keep the `clockgrove:due-work` effective actor. A successful resume reconciles
the SpaceDO alarm.

### A place that can't keep up

A place whose earliest due work, or oldest waiting act, is more than 2 s late, and still is 2 s
later, runs its own time slower than the world's clock
(`apps/runtime/src/place-pace.ts`); an act that meets more than 8 due steps slows it at once. Each step
halves the speed, down to the policy's `slowestSpeedPercent` (1 to 100, default 10; 100 never slows).
Its time goes on from where its work has reached, so nothing is skipped. After each 5 s of keeping up the speed
doubles; then it runs at 125% until it meets the world's clock. Work a minute late is
a gap, left to [durable catch-up](../runbooks/runtime.md#durable-sleeping-world-catch-up).

The world's system principal records each change as `SetPlaceSpeed`, which no transport accepts: a
`ClockPolicyChanged` event with the whole policy, so replay reads it. The policy's `pace`
(`speedPercent`, `simulationAnchor`, `wallAnchor`) is the place's own line; earned time is the lesser
of it and the clock's. `slowed` counts the spells. Where [time moves with play](time-with-play.md) a place never slows. Each place has its own owner and policy, so
none slows another, and an act arriving from elsewhere is recorded at the place's own time.

Everyone in the place perceives the change, whatever they can see or hear. A look carries
`pace: { speedPercent, says }` and `WorldStatus.clock` `placeSpeedPercent`, while it isn't 100.

Waiting acts start before waiting clock work, in the order they came. At the slowest speed, for as
long as it is still behind, new acts are refused `503 place_overloaded`; clock and rule controls are not.

### Client commands run at earned time

On a running [clock](../world-and-play.md#time), the owner first runs overdue due work (due at or before earned time), one
deadline per transaction, as the alarm would. The command then runs at earned time in its own
transaction, moving time with its own events only. Needs, wellbeing and plants are stored lazily
with an `integratedAt`, so nothing is integrated.

Environment boundaries (phase and weather changes, deliveries, spoilage, growth stages, threshold
crossings) are emitted only by an advance. If a lazy probe finds boundaries at or before earned time,
or cannot finish within its event budget, catch-up first commits one lazy advance through them
(boundary events only); the command then runs at that time. Time never moves backwards. A paused
clock earns nothing; the command runs at the current time.

More than 8 steps (due deadlines, continuation chunks, boundary advances), or a refused boundary
advance, commits those steps, then answers `503 world_catching_up` with `Retry-After`; nothing else
is recorded. A concurrent alarm's progress counts. If catch-up changed relied-on state,
`expected.partitionRevision` conflicts; nothing is rebased. Catch-up and the command carry the
owner generation and policy version.

Reads return stored state plus a derived `earned` view (`canonical: false`): needs, wellbeing and
plant growth integrated to earned time, never written.

`world.weather.set` v2 takes `{ schemaVersion: 2, rainIntensity }` at the command's own time; v1 is
refused `unknown-command-version`. `world.advance`'s optional `lazy: true` skips
integrating actors and plants.

## Authority and readiness

| Command | Grant |
| --- | --- |
| Physical commands | `runtime:world-command` |
| Clock controls | `runtime:world-clock` |
| `object.move_within_space` | `runtime:world-move-object` |
| `surface.repair` | `runtime:world-repair` |
| [`visitor.withdraw`](player-media.md#deleting-it) | `runtime:world-observe` (bringer, owner) |
| `purchase.grant`, `purchase.refund` | Built only by `POST /v1/runtime/purchases` under `runtime:world-purchase` ([purchase grants](usage.md#purchase-grants)) |

All require committed world participation. Grants are independent. This route refuses both
purchase types and `purchase:` and `purchase-refund:` command IDs. Workspace administration,
workspace grants and `runtime:no-op` never authorize physical mutation.

[Object settlement](../../packages/kernel/docs/spatial-movement.md#settled-objects) requires
`runtime:world-move-object` (`runtime-grant-missing` otherwise). Locally, owners opt in with
`clockgrove world dev --pack pack --grant-player-move-object` (only `player`, all spaces,
one run, audited as `clockgrove.local.grant` on stderr).
Why cites `object.settled`, recording the authenticated persona or, absent one, principal.
`physics.settlement@1` flags immovable targets at `payload.objectId` and out-of-bounds poses at `payload.pose`.

Tenant nonmembers receive no world data or readiness. Until ready, members receive
`409 {"error":"world_not_ready"}`.

### Checking the caller

The runtime verifies the token on each request. One Hyperdrive statement calls
`clockgrove.check_caller` for the exact issuer and subject and the requested scope.
A route that needs the principal before it can read the scope identifies first and
checks the scope separately. The handler selects the applicable branch facts and checks
its own grant. Inner play routes may share the same exchange's facts for the same
caller and scope. For a play visit, the same statement charges the mapped principal
for the exchange and body, resolves the room's home, prepares the act and marks the
live world played. The guest credential supplies the scope. A signed-in destination
comes from the bounded request and must match the mapped account. A private visit
therefore checks only its own world, independently of town bans or capacity.
The place uses these facts only for that visit. It may use the prepared answer for
the first fresh command ID. The admission of an act includes the player’s word
history, passed media and current placement. Retries and confirmations can need
their own receipts.

With no work due, a warm look adds one place statement. An act adds its save
before that look. Each model call adds a reservation and settlement. A refusal
before submission saves the private explanation in place of a command. The
authorized look supplies news, time, choices and requests together, recording
the player’s completed act at the same cut. A cold look loads the place in its
read. A cold act loads it before the save, claiming the generation under the
world clock principal. A missing immutable pack costs one further read.
Independent reaction and activation hints leave after the answer. A clock step
that owes an act time still waits for its rules.
Revocation, bans and token expiry apply on the next request.

### What an act asks first

Outside play admission, an act asks PostgreSQL once (`clockgrove.prepare_world_act`), then is settled in
order: non-member, stored answer, not ready, authorization, mode. A stored answer is read without the
questions after it. A refund's call also reads its grant's receipt. A visitor's text adds what its
screening needs, used only once the caller is authorized: the pack's own values for a sensitive-looking
detail, and the [judge's](personal-details.md) world and admission, released if the act is refused first.
What the judge records waits until the act is answered. Only a place not found, or a branch's before its
first write, is looked up again. A call that fails refuses the act.

## Result and retry identity

Results are `encodeCanonicalNode(WorldCommandResult)` with `commandId`, `outcome`, `value` and
`events`. Committed: 200. Kernel refusal: 409. Other failures return JSON `{"error": code}`:

| HTTP | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid_world_command` | The envelope or command does not decode |
| 401 | `authentication_refused` | No valid session |
| 403 | `authorization_refused` | Outside the tenant, or owner scope refused |
| 404 | `space_not_found` | An authorized caller named a space outside the world's partitions |
| 410 | `world-gone` | The guest token's private world has expired or been lost; start a new one |
| 409 | `world_not_ready` | Tenant member, world not ready |
| 409 | `world_command_conflict` (+ `kind`) | Stale epoch or revision; nothing written |
| 409 | `command_id_reused` | Same command ID with different accepted bytes |
| 409 | `world_continuation_pending` | The partition's open continuation runs first |
| 409 | `world_mode_refused` (+ `mode`, `reason`) | The space is `read_only` or `paused` ([world modes](usage.md#world-modes)); nothing ran. Clock controls run in every mode |
| 413 | `request_too_large` | Body exceeds 128 KiB for an act or read, 4 KiB for private world start or 2 KiB for guest join. Malformed starts return 400 `invalid_world_command`, malformed joins 400 `invalid_guest_join_request`. |
| 422 | `sensitive-text` | [Sensitive](sensitive-text.md) visitor text; nothing recorded |
| 503 | `world_catching_up` | More than 8 catch-up steps; retry after `Retry-After` |
| 500 | `durable_state_corrupt` | Stored state failed decoding or verification |
| 500 | `world_command_failed` (+ cause, to an operator) | Server failure; commit outcome may be unknown |
| 503 | `owner_unavailable`, `database_unavailable` | Owner or PostgreSQL unreachable; commit outcome may be unknown |
| 503 | `place_overloaded` (+ `retryAfterSeconds`) | [Too far behind](#a-place-that-cant-keep-up) at its slowest speed; nothing ran |
| 503 | `owner_mailbox_full` (+ `retryAfterSeconds`) | Owner mailbox full; nothing ran |
| 503 | `owner_mailbox_expired` (+ `retryAfterSeconds`) | Deadline passed while waiting; nothing ran |
| 503 | `owner_mailbox_timeout` (+ `retryAfterSeconds`) | Deadline passed after the command started; it may still commit |

To a `runtime:world-operate` holder, `world_command_failed` names its cause in log
vocabulary: `failureClass` (always; `internal` when unknown), `sqlState` (a PostgreSQL server
error's SQLSTATE) and `errorName` (only a platform error class, like `TypeError`).
Never a message, stack, SQL or identifier; others get the code alone.

Every 503 answer carries `Retry-After`. On any 5xx, retry with the same accepted
bytes and authenticated metadata: a committed command returns its stored outcome, even if the epoch
has since changed, with no new decision or effect. A caller without world authority who names an
unknown space gets the same denial as for a known one.

A success follows the PostgreSQL commit of receipt, authority decision, events, partition state and
schedule changes. Receipt identity includes the command and both epoch preconditions. The SpaceDO
runs admitted work through one mailbox
([physical owner mailbox](../runbooks/runtime.md#physical-owner-mailbox)); PostgreSQL assigns
canonical order at commit. Each persistence invocation owns one PostgreSQL connection and releases it
on success, failure and cancellation.

## Autonomous alarm bounds

Each SpaceDO owns at most one alarm.

| Bound | Value |
| --- | --- |
| Command attempts per activation | 4 |
| No new attempt after | 250 ms |
| Per kernel call (`DUE_WORK_ADVANCE_BUDGET`) | 16 inputs, 409,600 events |

These bounds apply to continuation chunks too. An accepted continuation runs first
(`continueWorldCommand`/`advanceDueWork`), keeping its attribution, random state, cursor and target;
it may exceed the admission cap.

Admission is a policy-version-fenced PostgreSQL transaction with an activation receipt; a duplicate
returns the same horizon. Pause, resume and policy changes supersede local alarm intent. Each native
incarnation claims one durable owner generation on the partition row. Retries carry the generation
observed before the first attempt, so a response-loss retry recovers its own claim and a superseded
incarnation is refused. A fenced owner never claims again. A native owner keeps one activation in
flight; each new admission deletes the partition's other receipts.

Runnable work leaves one near-term alarm; otherwise the alarm maps the next simulation deadline at
the committed speed. An earlier [game deadline](../../packages/domain/docs/game-turns.md)
wakes the owner at its wall time even in an empty place or a world that moves with play.
Paused or exhausted owners keep no polling alarm. A recovery alarm is installed
before canonical work, so an interruption after commit retries from committed state. A database
failure never rolls back an earlier committed chunk or admission.

Backlog beyond one activation escalates to `WORLD_CATCH_UP_WORKFLOW` (`WorldCatchUpWorkflow`)
without client traffic. Its envelope is
`{ version: 1, tenantId, worldId, timelineId, spaceId, applicationRunId }`; PostgreSQL binds the run
to its scope and wall-time target. It runs the same owner under the system principal, with the same
bounds and fences. The per-partition link is updated in place. Scheduled reconciliation recovers
accepted runs even after native retries are exhausted
([durable catch-up](../runbooks/runtime.md#durable-sleeping-world-catch-up)).

## Continuation and recovery

Committed `value.complete: false` can require further chunks. Only trusted owners resume with
application-minted chunk IDs. Clients cannot supply IDs or continuation state.

After restart or local-storage loss, the journal restores partition state, schedules and random
state. Hash mismatches halt recovery with a server integrity failure.

## Local qualification

`apps/runtime/test/world-owner/native-harness.ts` runs the production Worker, native Durable Object
adapters, installed packs, session authentication and a disposable PostgreSQL. The parent manages
PostgreSQL, bundle, loopback bridge and child. Via `withNativeWorldOwner`, the child submits
authenticated requests, invokes trusted continuation, inspects hydrated state and replaces
the runtime with or without local storage.

Autonomous parity runs every scenario and variant in `SCENARIOS` under headless `advanceClock`,
frequent alarms, bounded catch-up after sleep, `workflow-catch-up`, redelivery, restarts and runtime
replacement. Each run must end with no open continuation and is compared:

| Against | On |
| --- | --- |
| The headless run | `worldStateHash`, named random state, schedule queue hash (rebuilt from rows), command outcomes and event envelopes (ignoring `recordedAt`) |
| The pure kernel advancing through due deadlines only | The same hashes, without revision |
| The journal | Revision = birth revision + journaled kernel events |

Ordinary validation runs a representative alarm matrix; `pnpm test:long-run` runs the full matrix.
Hosted alarm delivery, queue delivery and cross-space transfer are not covered.

[Promises](../../packages/kernel/docs/tell.md#deadline-promises).

## A player's time in a running town

A timed visitor act takes effect at its start. Its committed answer and shared play outcome
give `nextFreeAt` in decimal simulation milliseconds. Talk takes no time and reports any
remaining busy end. Reads and talk bypass the queue.

No call is held for an earlier act of the same player. One that must wait is answered at once with
HTTP 202, `outcome` `waiting` and a value of `status` `waiting`: `act`, its kind; `doing`, what keeps
the player busy (`act`, `until`, and `someoneElse` when the act is done with another player who is
busy); `ahead`, how many of their acts come first; `startsAt` in simulation milliseconds; and
`startsInMs`, how soon that is, absent while the clock is stopped.

The act keeps its place in `clockgrove.waiting_acts`, at most 100 for each player and place. Further
calls get the mailbox's retry response. The space owner submits each as the command it was once its
player is free, in the order given, even after a restart. It is judged on the scene as it is then,
whatever revision and epochs it was sent at. The same command ID again answers how it stands now, and
never does it twice; with anything else under it, speech too, it is `command_id_reused`.

In a world with encrypted player journals the owner seals the queued command and sender context
under the player's world key. Only scheduling metadata and the request digest stay in the line.
At the turn, including after restart, the owner reads the still-pending row and opens it under the
player's live membership. A pending receipt must authenticate the same canonical command. Removing
the key prevents recovery even from a retained queue envelope.

A look's `acts` lists those that wait (`startsAt`), were `committed` (`value`) or were `refused` (`code`,
`reason`), each with its `commandId`, for up to a day.

Watering, harvesting, clearing, planting, filling and trading take the resident work turn
where declared. Reading takes no time. Other acts use [visitor lengths](time-with-play.md#what-an-act-takes).
