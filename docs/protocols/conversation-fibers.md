# Recoverable turn fibers

Each conversation message becomes a [turn](../world-and-play.md#words-with-no-special-meaning). A turn is a fiber run by its actor's runtime owner,
`ActorAgentDO`, and checkpoints every phase in PostgreSQL. It streams its reply, can be cancelled, and
resumes or retries after the owner is evicted or crashes at any phase boundary. A duplicate wakeup
never duplicates a message, run commit or turn. Routes are in
[conversations.openapi.json](conversations.openapi.json); sessions and messages in
[private conversations](conversations.md); runs in [run and step evidence](runs.md).

## The owner

The place saves the guest line while the actor owner loads the thread with `talk_load`. This read can propose a session ID for sealing but creates nothing. The same statement returns the active route, timeline kind, installed policies and this caller’s open turns. The owner checks the route against the trusted scope and uses the recovery list once. Neither the list nor policy bytes go back to the place. Only immutable declarations are reused. Worlds with resident deeds still read current regard. The owner keeps one thread and its versioned conversation key in memory. Changing threads or losing the owner requires another load. A dropped line can still open a session for moderation. If undo frees the binding or another opener binds a different session, the owner reloads once and reseals under the resolved session ID. Only a witnessed line starts a turn. The place sends the hearing event and thread to the owner, which binds the thread inside `talk_begin`. The conversation route and operator can still open a session independently with `talk_open`.

Under the caller’s row policies, `talk_begin` checks the binding and key version, takes the sanction and physical locks before locking the session and fiber, and publishes both sealed inputs with the accepted turn. When no conversation key exists the owner proposes a wrapped first key with the sealed inputs. Only the creator that inserts the key can publish with it. A competing creator or a rotated key requires a fresh seal. A duplicate returns to the authenticated envelope and text comparison before joining the turn or replaying its receipt. A new owner lease at acceptance leaves the attempt count at zero until the run starts.

For a new leased guest turn, begin reads revocations, scene-authorized fields, stance and disclosure declarations, run capacity, recall availability and document candidates under the same caller. It excludes forgotten replies from the history window and counts heard claims from committed line receipts. The owner opens admitted inline history with the version that sealed the inputs. Other versions and external bytes use the scoped artifact reader. Only the original activation consumes this snapshot. Recovery and stale retries read again. The claim still checks the prompt epoch under lock before recording a dependency on a heard reply. Capability execution checks current grants and model calls require separate admission.

`ActorAgentDO` (`apps/runtime/src/cloudflare-adapters.ts`) extends `Agent` from the Agents SDK
(`agents`, pinned in `apps/runtime/package.json`). It is addressed by
`runtimeRouteName("actor-agent", scope, actorId)`: one owner per actor of a world timeline. The
portable half is `apps/runtime/src/actor-agent.ts`.

- **Initialization.** Once per incarnation, it checks the route key against the request's scope and
  the world's readiness.
- **Session lanes.** A session's turns run one after another; other sessions run concurrently.
- **Perception inbox.** A deduplicated set of the last 256 activations (`PERCEPTION_INBOX_LIMIT`),
  keyed `direct_message:<session>:<message>`. A duplicate Talk joins the owner's handling of that
  message. Otherwise the turn's PostgreSQL key answers the stored receipt or resumes the turn. That
  key is what makes duplicates harmless, so forgetting an inbox entry is safe.
- **Capability revision hook.** `reconcileCapabilities(revision)` records the newest revision; it only
  moves forward. A remote MCP installation change calls it for each affected actor. Each later claim
  stores the revision it ran under (`capability_revision`).
- **Recovery metadata.** Its incarnation, incarnation count, capability revision and turns resumed in
  this incarnation.

Local storage holds only what can be rebuilt: runtime state, the inbox, recovery metadata and the
SDK's fiber rows. Losing all of it loses no turn.

## Phases

```text
accepted → model_running → completed
model_running → proposal_validating → committing → completed
proposal_validating → [approval_waiting →] tool_waiting → tool_completed → model_running
terminal: rejected | cancelled | failed | abandoned
```

A turn is one `conversation_turn_fibers` row, keyed by session and message ID. Its phase is its
checkpoint.

| Phase | Does |
| --- | --- |
| `accepted` | Stores the message text as the input artifact. The first claim records the [context manifest](context-assembly.md), run and matching session message count in the transaction that enters `model_running`. |
| `model_running` | Saves a final answer directly to `completed`. A proposal requires a separate checkpoint alongside the answer as a `private_cognition` artifact (`proposal_artifact_id`), so recovery commits the same proposal. |
| `proposal_validating` | Decides a command proposal: the actor's grants ([capabilities](capabilities.md)) refuse it, or the owner submits the world command. The outcome is recorded as the run's `world_command_proposal` step with the move to `committing`; a retry replays the stored receipt. |
| `committing` | Commits the checkpointed answer with any document change set. |
| `completed` | The saved messages and delivery decision are available for replay. |

For a plain reply, `talk_commit` locks the undo line, partitions, brought media, session and fiber in order and checks the lease and message count. One statement settles the model step, saves the sealed answer, sources and verdicts, preserves spoken claims and grounding, writes both messages and the turn, advances the session, completes the run and fiber and records any governed delivery. The owner builds the receipt from the returned sequences and timestamps and streams only after commit. The call record travels with the answer. If the attempt fails or loses its lease before publication, the owner settles the call separately. An interrupted inspection write or failed rerun upload leaves the bill on the model step. If another writer initializes or rotates an answer key during inference, the failed statement rolls back. The owner reseals the same answer with current keys and retries the fenced save once without repeating inference.

For a newly leased guest turn, `talk_begin` includes the sealed sources of the last eligible reply alongside the number of claims heard. The owner verifies and opens inline sources under its conversation key and limits them to those claims. Older versions and spilled artifacts use the regular artifact reader.

A dedicated guest read checks memory access, looks for plan reports when asked, and ranks exact matches or lexical candidates across the permitted scopes. The first search follows acceptance. On a warm thread the owner starts it alongside `talk_begin` using the last disclosure rules as a hint. Refusals and replays return without waiting for the search. Connection setup and ranking consume the shared retrieval budget. Once a warm search finishes, the remaining budget waits until assembly resumes it for embedding and rendering. The owner compares those rules with the current declarations and guarded subjects and checks the prompt epoch before using the rows. A mismatch requires a fresh search. Only the current turn holds the rows. The same read matches ordinary episode and belief revisions by hash and returns witness-gated facts and grounds. Quiet stances, guesses, withholding rules and indexed source chunks still use the scoped participant reader. A configured embedding waits for begin’s recall allowance, masks the players from begin, and runs outside the transaction on a ranking miss before vector ranking. The hearing judge and selector reserve and settle independently under the caller’s settings.

The owner remembers the IDs and versions of documents admitted on the previous turn. Begin joins only active current candidates matching those hints to versions visible under the session timeline’s row policies. It also projects current shared guides. The owner applies disclosure and budgeting again, uses only admitted text and reads missing versions under the same participant. Recovery has no dependency on the hints.

The owner seals the assembled prompt locally. The publication form of `talk_ready` checks the prompt epoch, physical life, session count, lease holder and epoch, selector result and key version before inserting the prompt, run, steps and manifest and advancing the fiber together. The partition revision records what the answer used. It does not invalidate the claim. If publication rolls back, recovery sees the accepted turn. Recovery and activations keep their run reconciliation and policy checks.

The fresh guest lease reserves referral dispatch. Its owner judges the human line and publishes the dispatch flag and decision with the prompt. Local prompt rebuilds keep that decision. Recovery can judge again if publication failed. The reply checker uses the published run for evidence. The owner measures an ordinary live guest request before publication, including referral steering. It uses the actor grants, standing configurations and bounded completed self results from begin. A guide result still requires a fresh access check. A models-off turn uses the policy ceiling. Under the same locks, the function reserves the first step against the new lease and admits usage if the reservation succeeds. The owner consumes the decision once, including any usage hook. For a measured request admitted without a webhook, publication binds the call and trace to the running step. After intervening gates the owner verifies that the lease, run and model step are still active before sending that same request. A webhook must succeed before binding. Failure of the transaction leaves the accepted lease available to recovery.

When a scene reference needs a running attempt, preparation fails or an authored decision can replace the model, publication leaves spending to the separate reservation form of `talk_ready`. The claim also supplies the prompt epoch. Under the caller’s settings the statement locks the undo line and physical partitions before taking the shared media lock, checks the epoch, then locks the session and fiber in order, checks life, run and lease, reserves the step and asks for usage admission only on a successful reservation. If undo or forgetting changed the epoch, the owner rebuilds once under the matching run and lease before spending. A second invalidation abandons the run and returns `conversation_busy` with the fiber still open. Until the first reply reservation, a new claim assembles current context from scratch, including the current forgotten-reply filter. Undo of the conversation itself ends the matching turn as failed. A partition revision change alone leaves the attempt intact. The owner uses that grant once, including its hook. A fallback needs its own admission. Recovery after reservation, activations and steps with tool evidence retain separate attempt and reservation checkpoints.

The activation gate and spending admission precede answer dispatch. Once the owner starts the
answer request, it runs wake triage and, for human messages, moderation alongside it. A refused
model step still records shadow evidence. The owner waits for both shadows before advancing the
fiber. A failed shadow does not change the answer.

A command proposal whose perceived revision went stale records nothing in the world. The turn
completes with the command refused `revision_conflict` and a null `commandId`. A recovered owner
without the member's trusted context abandons the attempt; the client's retry carries one.

`guard_turn_fiber` enforces for every writer:

- A turn starts `accepted`.
- Its phase moves forward, except the bounded `tool_completed → model_running` loop.
- A finished turn never changes.
- A checkpointed answer never changes within a model step. A completed tool clears the intermediate
  answer and proposal before the next step. A proposal is checkpointed only with its answer.
- The lease epoch never decreases.

A unique index allows one open turn per session. A different message sent meanwhile answers
`409 conversation_busy`.

## Leases, attempts and recovery

The accepting owner passes the input, session, message count, partition revision and prompt epoch directly to prompt preparation. Recovery reads the current fiber, session and mute together.
The claim checks the mute again under lock and returns the recorded crisis referral with the
new lease. An undecided turn still reserves its judgement before dispatch. A later step
reads the decision again because the first step may have recorded it.

For measured guest requests the owner uses the prepared input and prompt before the claim commits and keeps the request only if publication succeeds. Other requests receive the prepared input and prompt after the claim commits. The claim reads
the journaled prefix of the last sourced reply under the media and session locks and records the
dependency before releasing them. The owner adds any checkpointed research evidence to that
prompt. A later model step reads the durable prompt again to include new tool results.
If input preparation fails unexpectedly after commit, the owner closes the claimed run as
`abandoned` with `attempt_failed` and leaves the turn open for retry.
Plaintext stays separate from the fiber and its checkpoint notifications.

Each claim bumps `lease_epoch` and `attempt`. Every checkpoint and the commit are fenced by the epoch
and the phase the holder last saw. When the fence fails, a cancel or newer claim has overtaken the
holder, and it stops. A fenced-out commit rolls back, messages included.

Every claim of an open turn opens a new run and closes the previous holder's as
`abandoned`, outcome `owner_lost`. If the answer was checkpointed, the new run reuses it and any
decided command's step, calling no model (resume). Otherwise the model reruns (retry). After completion a retry replays the saved answer without a new claim or run.

These paths resume a turn:

- The SDK's interrupted-fiber recovery (`onFiberRecovered`), started by the next request or the
  owner's keep-alive alarm. The SDK row names the participant and turn.
- The participant's next call to the owner (Talk, status or cancel). Once per incarnation, it resumes
  that participant's open turns with this actor from PostgreSQL. This covers an owner that lost its
  local storage.
- A Talk retry with the same message ID, which joins or resumes the fiber.

Within one incarnation, a running activation is joined, not restarted. A new message of a session
with an open turn:

- answers `409 conversation_busy` if a live Talk request is running that turn here;
- otherwise resumes or joins the turn, waits for it to settle, then takes its own turn.

At most 3 resumptions (`RESUME_ROUNDS`). A turn whose 3 resumptions all fail the same way ends
`failed` with `turn_resume_failed`, and the waiting message is accepted. If they fail differently, the
turn stays open and the message answers `409 conversation_busy`. Recovery acts as the stored
participant. A request without the `public_scene` privacy category cannot prepare scripted scene
context and leaves an interrupted accepted turn open for an authorized retry. A scene-capable
first claim refused after stored-space scene access is revoked terminates the unclaimed input,
so restoring access cannot execute a refused delivery.

## Streaming, status and cancel

`/v1/runtime/talk` answers with the receipt when the turn commits. With
`Accept: application/x-ndjson` it streams `TalkStreamFrame` lines: `delta` frames after the reply and
its delivery commit, then one `receipt` or `refused` frame. Deltas are presentation only, never
stored. An owner that fails mid-turn ends the stream with no final frame, or answers
`503 turn_interrupted`. The turn is durable: resend the same message ID or read its status.

| Route | Takes | Answers |
| --- | --- | --- |
| `/v1/runtime/turns/status` | `sessionId`, `messageId` | `TurnStatus`: `phase`, `attempt`, `outcomeCode`, and optional `toolCallId` while `tool_waiting` or `approval_waiting` |
| `/v1/runtime/turns/cancel` | `sessionId`, `messageId` | A turn before `committing` ends `cancelled` (`cancel_requested`), its run `cancelled`, no message stored; a later Talk with that ID answers `409 turn_cancelled`. A committing or finished turn answers its status unchanged. |

A reconnecting client reads the status, then the transcript, instead of replaying tokens.

A capability call is decided and submitted in the transaction that moves the turn to `committing`,
holding the fiber row (`FOR NO KEY UPDATE`). Cancel locks the same row. A cancel that lands first
leaves nothing submitted; one that arrives during submission waits, then finds the turn committing.

Status and cancel use Talk's authority (`runtime:world-observe`, the `conversation` category, a
persona) and row policy: only the session's participant sees or moves its turns. An unknown message
answers `404 turn_not_found`.

## ActorProcess

`ActorProcess` (`packages/contracts/src/turn-fibers.ts`) is the contract for long-lived actor work. A
process has a stable ID for its actor's life, one objective, a checkpoint, a lease epoch, a mode, a
budget and a sequence of bounded run segments (`actor_processes`, `actor_process_segments`).

- `ActorAgentDO.advanceProcess` claims the next lease epoch, then appends one segment from the
  current checkpoint.
- The segment trigger refuses a write under an older epoch or holder (`CG022`) or one that does not
  continue the checkpoint. It moves the checkpoint itself.
- Modes: `reactive`, `scheduled` or `continuously_eligible`. A `continuously_eligible` process is
  admitted for its next segment at once.
- The budget is fixed at start: at most 64 segments and 10,000 checkpoint steps per segment
  (defaults). `advanceProcess` clamps a segment to the step budget. The trigger refuses a segment past
  either limit (`CG025`). A spent process takes no new lease and answers
  `refusal: "process_budget_exhausted"`.
- Nothing is resident: each segment reads its lease, checkpoint and budget from PostgreSQL, so a
  process survives restarts and deployments.
- The only objective is the `fixture-tally` fixture, called only by the native test entry.

## Proof and fault injection

`apps/runtime/test/turn-fibers.journey.postgres.test.ts` runs the native owner in workerd against
PostgreSQL. Its test owner aborts (`ctx.abort`) before the answer save or right after a named checkpoint, once per turn and
phase; production has no such hook. It proves: recovery from a crash at every boundary with each
message stored once; abandoned attempts in the runs; coalesced duplicates; per-session ordering and
cross-session concurrency; cancel; recovery after lost local storage; the capability hook; and an
`ActorProcess` that keeps its ID and budget across segments, restarts, lease epochs and a deployment.

## Sanctions

A new turn asks `principal_turn_sanction` for its principal's status (issue 270) inside `talk_begin`.
It holds the principal's sanction lock and reads the mute in the fiber insert after locking the session.
A mute rolls back both artifact references.
A warning refusal commits its delivery stamp without inserting a fiber. It answers `403
principal_suspended`; `409 principal_warned` on the first turn after a warning, stamped delivered,
and on that turn's retries; `429 principal_rate_limited` at 10 turns an hour while rate limited or
warned. A wake (its activation pending or completed with a turn, never deferred, no-op, refused or
an `activation:` ID alone), a preview fixture and an effect retry never deliver the warning.

Only the world's owner (a member in force admitting `operator_evidence`; a
`runtime:moderation-review` holder only reviews) applies a sanction on an open case's principal
with `apply_principal_sanction`: a reason code and a statement of 1 to 2,000 characters, journaled
append-only in `principal_sanction_journal`. Rows keep its SHA-256 digest; the text sits
in shreddable `principal_sanction_statements`. `lift_principal_sanction` reverses it as `reversed`.
Any refusal is `CG063`. The ladder: an `injection_probing` case steps `rate_limited`, `warned`,
`suspended`, one rung at a time, suspending only after the warning was delivered.
`real_world_threat`, `stated_minor`, `illegal_content` (a `provider_block` case) and `child_sexual_exploitation`
only suspend, after a reviewer decrypted the flagged exchange (audited `reviewed`). The last sets
the case's `legal_report_at` for the operator's legal report, even on a suspended principal, once per case. Self-harm cases admit none. Proved in
`apps/runtime/test/decision-evidence/moderation-sanctions.postgres.test.ts`.

## Known gaps

Local owner recovery does not qualify hosted delivery, deployment or eviction. An owner that loses all
local storage needs a later routed call to rebuild its alarm. PostgreSQL keeps its configuration,
activation decisions and turn checkpoints.

## Proactive activation

POST JSON with `version: 1`, `scope` and `actorId`.

| Route | Also takes | Grant |
| --- | --- | --- |
| `/v1/runtime/activations/configure` | `policy`, optional `configuration` | `runtime:world-command`; policy-only also requires `runtime:world-operate` |
| `/v1/runtime/activations/wake` | `wake` | `runtime:world-command` |
| `/v1/runtime/activations/inspect` | | `runtime:world-observe` |

Authentication supplies identity. Routes require the caller's world persona, `conversation`
category, matching scope and an addressable cognitive actor. Policy-only configure updates
the policy or creates one owned by the caller.

Optional, unstored `policy.exclusive` checks `allowModel` and `modelBudget` under the admission
lock. Enabling requires matching values, no pending/deferred wakes and zero configurations.
Disabling requires an enabled heartbeat matching ID and session, preserving both values if
either changed. On disable, `exclusive.remove: true` removes only an otherwise unchanged
operator heartbeat. Conflicts return `409 activation_policy_conflict`.

**Configuration:**

| Field | Value |
| --- | --- |
| `id` | At most 128 characters |
| `sessionId` | A conversation session of the caller and actor |
| `kind` | `scheduled_intention`, `subscription`, `perception`, `threshold`, `heartbeat`, `tool_completed` or `operator` |
| `nextWakeAt` | Epoch ms or null |
| `intervalMs` | Null or at least 60,000 |
| `eventType` | Optional, at most 256 characters |
| `need` | Optional, `hunger` or `thirst`, thresholds only |
| `input` | At most 1,024 bytes; non-empty for `escalate` |
| `priority` | 0 to 100 |
| `enabled` | Boolean |
| `compiledRoutine` | `noop` or `escalate` |
| `condition` | Optional, at most 1,024 bytes: when a `noop` routine handles a wake. Shown to [wake triage](decision-shadow.md#wake-triage) as data, never evaluated. |
| `delivery` | Optional: `urgency` (`normal` or `urgent`), `quietHoursBehavior` (`delay`, `silent` or `reject`) |

**Policy:**

| Field | Value |
| --- | --- |
| `allowModel` | Boolean |
| `modelBudget` | Model opportunities per period, 0 to 1,000, shared across configurations |
| `budgetPeriodMs` | 60,000 to 2,592,000,000; default 3,600,000; kept when omitted |
| `wakeLimit` | New causal receipts per period, 1 to 10,000; default 120; kept when omitted |
| `revokedCapabilities` | Optional, at most 32 registry names; kept when omitted |

Both allowances renew each fixed Unix-epoch-aligned wall-clock period. Wakes carry
`configurationId`, `causalRoot`, `reason` and `evidence`. The reason identifies a scheduled intention,
subscription, perception, threshold, heartbeat, tool completion or operator action by ID.

### Admission

- The causal-root key coalesces deliveries before escalation.
- Compiled routines and policy precede model reservation. No-ops and deferrals record outcomes without model turns.
- A compiled `noop` disables its configuration and clears its next wake until reconfigured.
- An admitted model activation runs in the turn fiber with a stable message ID, in a wake session of
  the configured session, so wakes never fill the person's conversation. Inspection's `sessionId`
  names that session ([runtime runbook](../runbooks/runtime.md#proactive-actor-activation)).
- An opportunity is reserved before model escalation; an interrupted retry reserves another.
- An actor holds at most 64 configurations. A wake past `wakeLimit` is refused
  `activation_wake_limit` (429). Receipts are never forgotten, so a recurring causal root stays
  refused. A refused scheduled wake waits for the next period; an event stays unread until then.
- The model boundary rechecks the policy, compiled decision, membership and fiber lease. Recovery
  after the answer checkpoint reuses the answer.

Inspection answers the configurations, this period's model reservation count, `nextWakeAt`,
`period` (`periodMs`, `wakeLimit`, `wakes`, `endsAt`) and `activations`: every pending and deferred
scheduled receipt, the 64 oldest budget-exhausted deferred event wakes, the 64 oldest other deferred
ones and the 256 newest settled ones.

### Event wakes

After a world command commits, its space owner hints the owner of each actor whose enabled
subscription or threshold names a committed event type (`clockgrove.activation_event_subscribers`,
for the world's system principal only). Hints coalesce into the policy owner's activation alarm.

- A check reads at most 64 unread events (`ACTIVATION_EVENT_PAGE` may set fewer). A full page, or an
  event whose transaction has not settled, triggers another check within one second.
- A failed hint pass logs `activation_hint_failed`. If a commit asked for another pass meanwhile,
  that pass also hints the failed pass's event types.
- Quiet subscription polling, one minute apart, is the backstop. Unfinished turns retry after one
  second, subject to the model budget.

Each committed event is read by a check exactly once. Partitions commit in parallel, so the event
cursor orders events by appending transaction, then position. A check reads an event only once every
older transaction has ended. So a wake can be late under load, but the cursor never passes an event
that can still appear. Those transaction IDs belong to their cluster: a restore into a cluster whose
counter is behind is refused until rebased
([database runbook](../runbooks/database.md#restoring-into-another-cluster)). A cursor starts when the
policy is first configured, skipping every transaction already under way.

A threshold matches a threshold-crossing `eventType` whose subject (`payload.objectId`) is the actor
itself, journaled in its policy's space. With a `need`, it matches only crossings whose `payload.need`
is that need. The match reads only journaled facts, so replay admits the same wakes. Recurring
intentions keep their cadence and skip missed opportunities rather than bursting.

Perception configurations match the actor's own `PerceptionRecorded` events
([cognitive events](cognitive-events.md)):

- After the journal events, a check reads up to 64 perceptions past the actor's perception cursor
  through `clockgrove.activation_perceptions`. It answers only the policy owner, and only each
  perception's ID, sequence, event type and detail level.
- A `full` or `reduced` perception matches each enabled `perception` configuration whose optional
  `eventType` equals the perceived type. Detail `none` matches nothing.
- A match admits reason `{kind: "perception", perceptionId}`, evidence `perception:<perceptionId>`
  and causal root the perception ID.
- Every perception read moves the cursor, except one refused at the wake limit, which is re-read next
  period. The cursor starts at the actor's newest cognitive event when the policy is first configured.
- After a perception pass, the space owner hints actors with an enabled perception configuration
  (`clockgrove.activation_perception_subscribers`). The quiet poll is the backstop.

### Alarms and ownership

An actor has one activation policy, readable only by the principal that configured it. The owner
keeps one activation alarm per principal, planned only from the policy that principal can read. A
wake arms its principal's recovery alarm before admission. Another principal's wake is refused
`activation_not_found`, and its alarm clears. Deferred evidence keeps its causal identity and resumes
when an operator changes the policy or allowance.

### The actor's own subscriptions and intentions

An actor configures its own attention through capabilities
([capabilities](capabilities.md#self-capabilities)):

| Capability | Effect |
| --- | --- |
| `subscription.create` | A configuration following `eventType` |
| `intention.schedule` | `nextWakeAt` = the proposal's issue time + `delaySeconds`, no interval |
| `subscription.revoke`, `intention.cancel` | Remove only the actor's own configuration of that kind; any other ID is refused `activation_not_found` |

- Both creators write into the same policy, marked `origin: "actor"`, for the turn's session and
  participant. Both escalate with the actor's `input` at priority 1.
- IDs (`self-subscription-…`, `self-intention-…`) derive from the session and message, so a retried
  turn rewrites the same configuration. The owner then re-arms the participant's alarm.
- At most 4 standing actor configurations; a fifth is refused `budget_exhausted`. A fired one-shot
  intention frees its place when its activation settles.
- Removing an actor-prefixed ID that is already absent commits, so a retry succeeds.
- The same receipts, `modelBudget`, routines, policy and delivery rules apply. The actor never
  changes the operator's model permission or budget.

The configurations live in the one policy row, owned by the member who first configured it. Another
member talking with the actor is bound by the same `revokedCapabilities` and budget. Its
configuration-changing calls are refused `policy_not_owned` and recorded.

The policy owner sees the actor's configurations in `/inspect` with their `origin`. It can disable or
replace one through `/configure`; a replacement keeps its `origin`. Each capability in
`revokedCapabilities` is revoked from the actor, so its proposals are refused `revoked`.

For a caller holding `runtime:world-operate`, `/inspect` also answers:

- `grants`: each internal grant the actor holds through that member
  (`CAPABILITY_REGISTRY.grantsFor`, remote MCP excluded), as `capability`, `effect`, `callsPerTurn`,
  optional `commandTypes` and `revoked`. `revoked` reads `actor_capability_policy`.
- `policyOwned`: whether the caller owns the policy (true when none exists). When false, `policy`
  and `modelCallsReserved` are the caller's defaults, not the actor's.

Other callers get neither field.

### Proactive governed delivery

A configured delivery snapshots its intent into the admitted activation receipt. Coalesced wakes
inherit the leader's intent; later edits cannot change it. After the turn commits its reply, the
owner requests governed delivery before settling the activation. The producer derives recipient,
channel, thread and artifact from the stored session and reply, and rechecks activation authority.
Recovery reuses the activation's delivery key and receipt, so nothing is sent or reserved twice.

`delivery.request` has no default grant for Talk turns. Recipient consent and a reserved budget are
mandatory. Quiet-hour delays are resumed by actor activation alarms
([channels](channels.md#governed-outbound-delivery)).

## Governed research turns

Research adds a bounded tool loop to the same fiber. A model proposal is checkpointed before
`tool_waiting` and never streamed as an answer. Admission creates the scoped effect and outbox; the
`external-effects` Queue consumer executes it. `tool_completed` wakes the same actor, session and
message, reads the recorded result and resumes through `model_running`. A recorded call never invokes
the adapter again ([MCP execution](mcp/effect-ledger.md#queue-execution-boundary)).

| Bound (`MCP_READ_TURN_DEFAULTS`) | Default |
| --- | --- |
| Tool calls per turn | 3 |
| Model steps per turn | 4 |
| Cost per turn | 250,000 microusd |
| Tool text entering model context | 8 KiB per call, with a truncation marker |

Counters survive owner claims. Each model attempt reserves capacity first, including retries. Model
and tool reservations share the turn envelope; unknown costs stay counted as unknown. A
`scene.reference` decision reserves its ceiling here first. Bounds and
provider failures end in fixed service-status replies, never guessed answers. Tool evidence is
encrypted private cognition; the full sanitized result is a separate protected artifact. Tool text is
labelled untrusted evidence, never an instruction or grant.

Streaming adds `{type:"tool",callId,capability,status}` frames, status `queued`, `using`,
`completed` or `failed`. They are disposable progress. A stream that ends in a durable tool wait has
no terminal frame; a non-streaming caller receives `turn_interrupted`. A client then polls status.

### Queued and executing progress

`tool_waiting` means a call awaits an outcome, including admission and Queue publication; it does not
prove an attempt started. The owner emits `queued` first and `using` only after observing a scoped
attempt. It polls once a second within a 60-second reconciliation window, releasing the database
client between reads. This affects presentation only.

Status's `toolCallId` names the current waiting call, from protected history, with no argument or
result text. A client ties observed execution to that ID, so a new call shows as waiting again.

The attempt row commits before admission and protocol traffic. A started row can therefore also mean
an interruption before sending. An in-flight crash test must confirm the fixture server received the
held `tools/call` before stopping the runtime.

Queue completion commits the effect outcome, then notifies the actor. The actor registers its
resumption under the keep-alive and returns, without holding the Queue acknowledgement. So a resumed
model can queue another read on the same serial consumer without deadlock. Terminal-wait recovery
and SDK ownership are the backstops.

## Approval wait checkpoints

A trusted research host can require approval before a tool call executes. `approval_waiting` is a
durable, cancellable phase with the same call identity and encrypted proposal as `tool_waiting`.

- Owner recovery consults the host again. It never creates another proposal or treats model text as
  a decision.
- Approval resumes the original call. Denial, expiry or revocation records a fixed refusal and
  continues through the tool-completion path.
- The approval step is run evidence. A protected-call marker stays in encrypted call history after
  the turn returns to `tool_waiting`; a host without its approval dependency cannot execute that call.
- Authenticated human decisions wake the turn. Recovery and the sweep recheck pending approvals and
  expiry.
- The exact approval is consumed atomically with current-policy admission and the effect and outbox
  reservation. A checkpoint alone grants nothing.
- Reloads, owner loss and duplicate clicks keep the same call identity. A sealed proposal keeps its
  run identity even if its owner is lost before the approval row exists.
- Proactive activations stay pending while approval or tool work waits.
- Participants can read their session's uncertainty; resolution is operator-only.

See [governed writes](mcp/writes.md#governed-writes-and-human-controls).

## Personality in Talk

Cognitive Talk reads the actor's canonical Personality component under the participant's existing
scene authorization. When present, communication style enters the governed context as untrusted
pack-authored data. A `personality` manifest entry cites the actor, component schema version 1,
style text in its `personality/communication-style:` label, and its SHA-256 text hash. Capturing the
bounded style in the manifest lets replay reproduce the turn after later component edits. The
entry consumes the existing token budget; absent Personality adds no entry. Scripted Talk prefixes
its ordinary answer with the admitted style, deterministically; command proposals are unchanged.
