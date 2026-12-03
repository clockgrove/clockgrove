# Recoverable turn fibers

Wave 5 §7 and RW-0503, local path (issue 18). This also builds the `ActorAgentDO` foundation
(RW-0307) that Wave 3 moved here. Each Caretaker Talk message becomes a turn. A turn is a fiber run
by its actor's runtime owner, `ActorAgentDO`, and it checkpoints every phase in PostgreSQL. It
streams its reply, can be cancelled, and resumes or retries after the owner is evicted or crashes
at any phase boundary. A duplicate wakeup never duplicates a message, a run commit or a turn. The
routes are in [conversations.openapi.json](conversations.openapi.json). Sessions, messages and
limits are described in [private conversations](conversations.md), and runs in
[run and step evidence](runs.md).

## The owner

`ActorAgentDO` (`apps/runtime/src/cloudflare-adapters.ts`) extends `Agent` from the Agents SDK,
pinned at `agents` 0.33.0 (`apps/runtime/package.json`). It is addressed by
`runtimeRouteName("actor-agent", scope, actorId)`, so one owner serves one actor of a world
timeline. The portable half is in `apps/runtime/src/actor-agent.ts`.

- **Initialization.** It checks the route key against the request's scope and the canonical
  world's readiness (the Wave 0 shell), once for each incarnation.
- **Logical session routing.** Each session has its own lane. A session's turns run one after
  another, and other sessions' lanes run at the same time.
- **Perception inbox.** It keeps a deduplicated set of the last 256 activations, keyed
  `direct_message:<session>:<message>` (Wave 5 §5.2). A duplicate is not admitted again: a Talk
  the inbox did not admit joins the owner's acceptance or run of that message without accepting it
  again. One the owner is not handling falls to the turn's key in PostgreSQL, which answers the
  stored receipt or resumes the turn. Decision: 256 entries. What makes any duplicate harmless is
  that key, so forgetting an entry is safe.
- **Capability revision hook.** `reconcileCapabilities(revision)` records the newest revision, and
  the revision only moves forward. Each later claim of a turn stores the revision it ran under
  (`capability_revision`). RW-0506 will announce grant changes through this hook.
- **Recovery metadata.** The owner records its incarnation, how many incarnations it has had, the
  capability revision and how many turns this incarnation resumed.

The owner's local storage holds only what can be rebuilt: the Wave 0 runtime state, the inbox, the
recovery metadata and the SDK's own fiber rows. Losing all of it loses no turn.

## Phases

```text
accepted → context_pending → context_ready → model_running → proposal_validating
         → tool_waiting → tool_completed → model_running (for a read)
         → committing → finalizing → completed
terminal: rejected | cancelled | failed | abandoned
```

A turn is one `conversation_turn_fibers` row (migration 0038), keyed by session and message ID.
Its phase is its checkpoint. The phases do this:

- `accepted`: the message's text is stored as its input artifact.
- `context_pending`, then `context_ready`: fixes the session revision the turn reads. Each claim
  assembles its attempt's context ([context assembly](context-assembly.md)) with its run, since
  the run's prompt and manifest are that context.
- `model_running`: computes and stores the answer as a protected artifact. A document proposal
  (issue 17) is stored beside it as a `private_cognition` artifact (`proposal_artifact_id`), so a
  recovered attempt commits the same proposal. This checkpoint is the `proposal_validating` move.
- `proposal_validating`: a document proposal is validated where it commits. A command proposal
  (issue 19) is stored beside the answer as a `private_cognition` artifact with its issue time and
  perceived revision, and is decided here: the actor's grants ([capabilities](capabilities.md))
  refuse it, or the owner submits the ordinary world command. Either way the outcome is recorded as
  the run's `world_command_proposal` step with the move to `committing`, so a recovered attempt does
  not decide it twice; a retry replays the stored command receipt. A command whose perceived
  revision went stale before submission (the world owner's partition revision conflict) records
  nothing in the world. The turn completes with the command refused `revision_conflict` and a null
  `commandId`, and the browser offers to retry the message against the current world (issue 323).
  A recovered owner without the
  member's trusted context abandons the attempt, and the client's retry carries one.
- `committing`: appends the Caretaker message, the reply, the conversation turn, any document
  change set and the run's commit step, and moves the fiber to `finalizing`, all in one
  transaction. The runtime reads the checkpointed proposal back under the same one-call
  `private_cognition` ceiling it wrote it with; no route returns it to the participant.
- `finalizing`: releases the turn.

SQL guards (`guard_turn_fiber`) enforce these rules for every writer:

- A turn starts `accepted`.
- Its phase moves forward, with the bounded `tool_completed → model_running` research loop.
- A finished turn never changes.
- A checkpointed answer never changes within a model step. A completed tool resets the intermediate answer/proposal before the next step; a declared research bound replaces it with a fixed service-status reply. A proposal is checkpointed only with its answer.
- The lease epoch never decreases.

A session holds at most one open turn, enforced by a unique index. A different message sent while
one is open answers `409 conversation_busy`. That is what orders a session's turns.

## Leases, attempts and recovery

The owner claims a turn before running it, and each claim bumps `lease_epoch` and `attempt`. Every
checkpoint and the commit are fenced by the epoch and the phase this holder last saw. When the
fence fails, a cancel or a newer claim has overtaken this holder, and it stops. A commit that has
been fenced out rolls back, messages included.

Every claim before `finalizing` opens a new run (0036). A claim closes the previous holder's open
run as `abandoned` with outcome `owner_lost`, so every abandoned attempt is recorded. If the answer
was already checkpointed, the new run's model step succeeds with that same artifact, and the turn
commits it without asking the model again (resume). Before that point the model runs again
(retry). A claim at `finalizing`, after the commit, only finalizes and opens no run.

A Durable Object has a single live instance, so a new incarnation of the same owner takes over a
turn at once. These paths resume a turn:

- The SDK's interrupted-fiber recovery (`onFiberRecovered`), started by the next request or by the
  owner's persisted keep-alive alarm. The SDK row's snapshot names the participant and the turn.
- The participant's next call to the owner (Talk, status or cancel). Once per incarnation, it
  resumes that participant's open turns with this actor from PostgreSQL. This covers an owner that
  lost its local storage, and the SDK rows with it.
- A Talk retry with the same message ID, which joins the running fiber or resumes it.

Within one incarnation, an activation that is already running joins that run instead of starting
another. A new message of a session with an open turn reads that turn from PostgreSQL. If a live
Talk request is running it in this owner, the message answers `409 conversation_busy`. Otherwise
its request died with a lost owner: the message resumes (or joins) that turn, waits for it to
settle, then takes its turn, so a member's next message after a dead request is not refused.
Decision: at most 3 resumptions (`RESUME_ROUNDS`), since each one claims the turn under a new
attempt and one normally settles it. A turn whose 3 resumptions all fail the same way is poison:
it ends `failed` with outcome code `turn_resume_failed`, which its run records and turn status
shows the person, and the waiting message is accepted. Resumptions that fail differently (the
cause still changing, so possibly transient) leave the turn open, and the message answers
`409 conversation_busy`. The fiber row's key decides between incarnations. Recovery acts as the stored participant,
whose accepted message started the turn.

## Streaming, status and cancel

`/v1/runtime/talk` answers when the turn commits: the same receipt as before. Sent with
`Accept: application/x-ndjson`, it streams `TalkStreamFrame` lines instead: `delta` tokens after the reply and its governed delivery commit, then
one `receipt` or `refused` frame. Deltas are presentation only. They are never stored, and a client
must not treat them as the reply. An owner that fails mid-turn ends the stream without a final
frame, or answers `503 turn_interrupted`. The turn is durable, so the client resends the same
message ID, or reads its status. Completion clears only that message’s pending tab state, so an older recovered request cannot discard a newer saved message in the same session.

`/v1/runtime/turns/status` (`sessionId`, `messageId`) answers the durable `TurnStatus`: `phase`,
`attempt` and `outcomeCode`. A reconnecting browser reads the status, then the transcript, instead
of replaying tokens.

`/v1/runtime/turns/cancel` cancels a turn that has not started committing. The turn ends
`cancelled` with outcome `cancel_requested`, its run ends `cancelled`, and no message is stored. A
later Talk with that message ID answers `409 turn_cancelled`. A turn that is already committing or
finished keeps its phase, and cancel answers its status unchanged.

A capability call is decided and submitted inside the transaction that records it and moves the
turn to `committing`, holding the fiber row (`FOR NO KEY UPDATE`) throughout. Cancel locks the same
row, so the two exclude each other: a cancel that lands first leaves nothing submitted, and one that
arrives during submission waits, then finds the turn committing.

Status and cancel use Talk's authority (`runtime:world-observe`, the `conversation` category and a
persona) and its row policy. Only the session's participant sees or moves its turns. An unknown
message answers `404 turn_not_found`.

The browser panel (issue 323) reads the durable status once a second while a turn is in flight and
shows one of Wave 5 §14's user-visible states. It shows "Cancel turn" while the phase is cancellable.
A deferred activation from `/v1/runtime/activations/inspect` is listed as runtime status, never as
the actor's words. Its run drawer reads `/v1/runtime/runs/inspect` and appears only when
`/v1/runtime/runs/search` answers, which needs the inspector's `runtime:world-inspect` grant.
Its "Internal grants" view appears only when `/v1/runtime/activations/inspect` answers `grants`,
which it does only for an operator (below). Revoke sends a policy-only `/configure` with the
policy's current `allowModel` and `modelBudget` and the revoked list plus that capability.

## ActorProcess

`ActorProcess` (`packages/contracts/src/turn-fibers.ts`) is the contract for long-lived actor work
(Wave 5 §1). A process has a stable ID for its actor's life, one objective, a checkpoint, a lease
epoch, a mode, a budget, and a sequence of bounded run segments (`actor_processes` and
`actor_process_segments`, 0038 and 0079).

- `ActorAgentDO.advanceProcess` runs one segment. It claims the next lease epoch, then appends one
  segment from the current checkpoint.
- The segment trigger refuses a write under an older epoch or holder (`CG022`). It also refuses a
  write that does not continue the checkpoint, and it moves the checkpoint itself.
- A process's mode is `reactive`, `scheduled` or `continuously_eligible`. A `continuously_eligible`
  process is admitted for its next segment at once, without waiting for an event.
- Its budget is fixed at start, like its objective: the segments it may run (at most 64, the
  default) and the checkpoint steps one segment may advance (at most 10,000, the default).
  `advanceProcess` clamps a segment to the step budget. The segment trigger refuses a segment past
  either limit (`CG025`), and a process whose segments are spent takes no new lease. The call then
  answers the unchanged process with `refusal: "process_budget_exhausted"`.
- Nothing about a process is resident: each segment reads its lease, checkpoint and budget from
  PostgreSQL, so the process carries on across owner restarts and deployments.
- The only objective today is the `fixture-tally` fixture. Only the native test entry calls it.
- Proactive activations use the same turn fiber, as described below.

## Proof and fault injection

`apps/runtime/test/turn-fibers.journey.postgres.test.ts` runs the native owner in workerd against
PostgreSQL. Its test owner ends its incarnation (`ctx.abort`) right after a named checkpoint, once
for each turn and phase. Production has no such hook. The journey proves these cases:

- A crash at every boundary, including mid-stream, recovers, and the transcript holds each message
  exactly once.
- The runs show each abandoned attempt.
- Duplicate deliveries coalesce.
- Turns are ordered within a session, and sessions run concurrently.
- A running turn can be cancelled.
- An owner that lost its local storage recovers.
- The capability hook works.
- An `ActorProcess` keeps its ID across segments, owner restarts and lease epochs.
- A `continuously_eligible` process keeps its budgets and carries on after a deployment: the native
  runtime is disposed and its local storage deleted between two segments.

## Known gaps

Local owner recovery does not claim hosted delivery, deployment or eviction qualification.
An owner that loses all local storage needs a subsequent routed call to rebuild its alarm;
PostgreSQL retains its configuration, activation decisions and turn checkpoints.

## Proactive activation

The authenticated Runtime HTTP API exposes three POST routes, each with a JSON body containing
`version: 1`, `scope` (the existing browser scope) and `actorId`:

- `/v1/runtime/activations/configure` additionally takes `policy` and an optional `configuration`.
  Without `configuration` (issue 323) only the policy changes: no configuration is added or
  replaced, and a policy that does not exist yet is created, owned by the caller. Such a
  policy-only request also needs the operator grant `runtime:world-operate`; without it, 403.
- `/v1/runtime/activations/wake` additionally takes `wake`.
- `/v1/runtime/activations/inspect` returns the actor's bounded activation evidence, configuration,
  this period's model reservation count, its `period` and `nextWakeAt`.

Configuration and explicit wakes require `runtime:world-command`. Inspection requires
`runtime:world-observe`. All three require the caller's world persona, the `conversation` privacy
category, matching authorized scope, and an addressable cognitive actor. The caller's identity is
supplied by authentication, never by the body. A configuration belongs to a conversation session
of that participant and actor.

A configuration contains `id`, `sessionId`, `kind`, `nextWakeAt` (epoch milliseconds or null),
`intervalMs` (milliseconds or null, at least 60,000 when set), optional `eventType`, `input`,
`priority` (0–100), `enabled` and
`compiledRoutine` (`noop` or `escalate`), an optional `condition` (text, at most 1,024 bytes: what must hold for a `noop` routine to handle a wake, shown to [wake triage](decision-shadow.md#wake-triage) as data and never evaluated), plus optional `delivery` with `urgency` (`normal` or `urgent`) and `quietHoursBehavior` (`delay`, `silent` or `reject`). Omitting delivery preserves existing behavior. The policy contains `allowModel` and `modelBudget`, a
model-opportunity allowance per budget period (0–1,000) shared across the actor's configurations,
optional `budgetPeriodMs` (60,000 to 2,592,000,000; default 3,600,000) and `wakeLimit` (new causal
receipts per period, 1 to 10,000; default 120), both kept when omitted, and optional
`revokedCapabilities` (below). Periods are fixed wall-clock windows from the Unix epoch on the
runtime's clock (issue 358); a new period renews both the wakes and the model allowance.
An opportunity is reserved before model escalation; interrupted model retries reserve another. A wake
contains `configurationId`, `causalRoot`, `reason` and `evidence`. Its discriminated reason is one
of Wave 5 §5.2's scheduled intention, subscription, perception, threshold, heartbeat, tool
completion or operator reasons, with the corresponding reason identifier.

The actor's canonical causal-root key coalesces deliveries before escalation. Deterministic
compiled routines and policy run before a model opportunity is reserved; a no-op or deferred
activation records its outcome without opening a model turn. An admitted model activation uses a
stable message ID in the existing recoverable turn fiber, in a wake session of the configured
session rather than the configured session itself (issue 366), so wakes never fill the person's
conversation; inspection's `sessionId` names the session its turn runs in (the runbook's Proactive
actor activation section describes wake sessions). Inspection preserves its reason, causal
root, participant attribution, decision and next wake. Configurations and durable deduplication
receipts are bounded to 64 configurations and `wakeLimit` new causal receipts per period; a wake
past the limit is refused `activation_wake_limit` (429) rather than forgetting an old receipt and
risking duplicate execution. Receipts are never forgotten, so a causal root that recurs is still
refused. A scheduled wake refused at the limit waits for the period's end, and an event stays
unread until then. Inspection answers `period` (`periodMs`, `wakeLimit`, `wakes`, `endsAt`) and
a bounded `activations` list: every pending and every deferred scheduled receipt, the 64 oldest
budget-exhausted deferred event wakes, the 64 oldest other deferred ones and the 256 newest
settled ones (the runbook's Proactive actor activation section gives each limit's reason).

A compiled `noop` decision disables that configuration and clears its next wake, suppressing
repeated empty opportunities until an operator reconfigures it. Subscriptions and thresholds wake on
events: after a world command commits, its space owner asks the owner of each actor whose enabled
subscription or threshold names a committed event type for a check within one second
(`clockgrove.activation_event_subscribers`, migration 0042, answers only those actors' routes to the
world's system principal). Repeated hints coalesce into the policy owner's activation alarm. A
check that reads a full page of unread events (64, unless `ACTIVATION_EVENT_PAGE` sets fewer), or
sees an event whose transaction has not settled, checks again within one second. A failed hint pass logs `activation_hint_failed`; when a commit
during it asked for another pass, that pass hints the failed pass's event types too. Quiet
subscription polling, one minute apart, remains the backstop for a lost or failed hint; unfinished
turns retry after one second, subject to the model budget. These are explicit local bounds, rather
than continuously running actor processes.

Each committed event a subscription or threshold can match is read by its check exactly once,
however partitions interleave their commits. Partitions of one timeline commit in parallel, so a
lower journal position can become visible after a higher one. The actor's event cursor therefore
orders events by the transaction that appended them, then by position, and a check reads an event
only once every older transaction has ended (migration 0043). An event can wait behind an open
transaction, so a wake can be late under load, but the cursor never passes an event that can still
appear. Acknowledging an event moves the cursor forward only, and causal-root receipts still
coalesce a repeated delivery into one activation. Those transaction IDs belong to the cluster that
wrote them: a restore into a cluster whose counter is behind them is refused, and the repair rebases
them first (migration 0044, [database runbook](../runbooks/database.md#restoring-into-another-cluster)).

An actor has one activation policy, and only the principal that configured it can read it. The
actor's owner keeps one activation alarm per principal. Each configure, wake and check plans only
the alarm of the principal it runs for, from the policy that principal can read. A wake arms its
principal's recovery alarm before admission, so admitted work survives an owner loss. Another
principal's wake reads no policy and is refused with `activation_not_found`. Its own alarm then
finds nothing and clears. The policy owner's scheduled intentions, heartbeats and subscription
checks stay armed.

Threshold configurations match a canonical threshold-crossing `eventType`; deterministic world
logic owns evaluation of the physical condition. A threshold matches only a crossing whose subject
(`payload.objectId`) is the actor itself, journaled in the space of the actor's activation policy.
Another actor's crossing, or one in another space, never wakes it. A threshold may name a `need`
(`hunger` or `thirst`, only on a threshold); it then matches only a crossing whose `payload.need` is
that need, so a hunger threshold is not woken by the actor's own thirst crossing, nor by an event
that carries no need. Without one it matches any of the actor's own crossings of its `eventType`.
Both fields are read from a plain payload or from a journaled kernel event's payload. The match reads only journaled
facts, so a replayed check admits the same wakes. Hints still go by event type, and a check that
matches nothing admits nothing. An event cursor starts when the actor's policy is
first configured: it skips the events of every transaction already under way or finished by then.
Recurring intentions retain their scheduled cadence and skip missed opportunities instead of
producing an unbounded catch-up burst.

Perception configurations (issue 484) match the actor's own private perceptions
([cognitive events](cognitive-events.md)), which a world whose pack declares cognition records after
each commit. After the journal events, a check reads up to 64 of the actor's `PerceptionRecorded`
events after its perception cursor, in the order its cognitive journal recorded them, through
`clockgrove.activation_perceptions` (migration 0092). That function answers only the policy's own
principal, and only each perception's ID, sequence, perceived event type and detail level, never its
body, which stays behind the `private_cognition` ceiling. A perception at detail `full` or
`reduced` matches each enabled `perception` configuration whose optional `eventType` is the perceived
event's type (any type when it has none); one the actor missed through inattention (detail `none`)
matches nothing. A match admits a wake with reason `{kind: "perception", perceptionId}`, evidence
`perception:<perceptionId>` and causal root the perception ID, so a perception delivered again, or
matched by a second configuration, is one activation. Every perception read moves the cursor
forward, matched or not, except one refused at the wake limit, which is read again next period. The
cursor starts at the actor's newest cognitive event when its policy is first configured, so earlier
perceptions never wake it. After a perception pass records perceptions, the space owner hints the
owner of each actor with an enabled perception configuration
(`clockgrove.activation_perception_subscribers`, for the world's system principal only); the quiet
poll is the backstop. The turn-time `You perceive:` digest is unchanged.

The model boundary rechecks the current policy, compiled decision, membership and fiber lease.
Recovery after the answer checkpoint reuses the answer. Deferred evidence keeps its causal
identity and can resume when an operator changes the policy or allowance.

### The actor's own subscriptions and intentions (issue 322)

An actor configures its own attention through the capability registry
([capabilities](capabilities.md#self-capabilities)): `subscription.create` and
`intention.schedule` write an ordinary configuration into the same policy, marked
`origin: "actor"`, for the turn's own session and participant. A subscription follows its
`eventType`; an intention has `nextWakeAt` set to the checkpointed proposal's issue time plus
`delaySeconds`, with no interval. Both escalate with the actor's `input` at priority 1. Their IDs
(`self-subscription-…`, `self-intention-…`) are derived from the session and message, so a retried
turn rewrites the same configuration. After each change the actor's owner re-arms the
participant's activation alarm.

They are activations like any other: the same causal-root receipts coalesce and deduplicate their
wakes, so replaying a wake answers the recorded activation; each escalation reserves from the same
`modelBudget`; the same compiled-routine, policy and delivery rules apply. The operator's model
permission and budget are never changed by the actor. An actor holds at most 4 standing
configurations of its own (decision, issue 322); a fifth is refused `budget_exhausted`.
`subscription.revoke` and `intention.cancel` remove only the actor's own configuration of that
kind; any other ID is refused `activation_not_found`. Removing an actor-prefixed ID that is already
absent commits, so a retry after the removal committed records it rather than a refusal. A fired
one-shot intention retires when its activation settles: its receipt stays and a replayed wake
answers from it, but it no longer holds one of the 4 standing places.

The configurations live in the actor's one policy row, owned by the member who first configured it.
Another member talking with the same actor is bound by the same `revokedCapabilities` and model
budget, but its calls that would change the configurations are refused `policy_not_owned` and
recorded.

The policy owner sees the actor's configurations in `/inspect`, with their `origin`, and can disable
or replace one through `/configure`; the replacement keeps its `origin`. The configure route's policy
also takes an optional `revokedCapabilities` list (at most 32 registry names). Each named capability
is revoked from the actor's grants, so its proposals are refused `revoked`. Omitting the field keeps
the stored list; inspection answers it in `policy.revokedCapabilities`.

For a caller holding the operator grant `runtime:world-operate` (issue 323), `/inspect` also answers
`grants`: each internal grant the actor holds through that member (`CAPABILITY_REGISTRY.grantsFor`,
remote MCP grants excluded) as `capability`, `effect`, `callsPerTurn`, optional `commandTypes` and
`revoked`. `revoked` reads the actor's canonical revocations (`actor_capability_policy`), whichever
member owns the policy. `policyOwned` says whether the caller owns that policy (true when none
exists yet); when false, `policy` and `modelCallsReserved` are the caller's defaults, not the
actor's, and the browser shows neither the budget nor a Revoke control. Other callers' answers
have no `grants` or `policyOwned` field.

These routes provide the local operator and inspector surface. The activation journey is intended
for native workerd/PostgreSQL local proof; it does not establish hosted delivery. Wave 5
qualification and hosted delivery remain separate obligations.

### Proactive governed delivery

An explicitly configured delivery snapshots its intent into the admitted activation receipt (migration 0052). Coalesced wakes inherit the canonical leader’s intent; later configuration edits cannot change it. After the ordinary turn commits its encrypted actor reply, the actor owner requests governed private delivery before settling the activation. The producer derives the recipient, channel/thread and artifact from the stored authorized session and reply, and rechecks current activation authority. Recovery uses the stable activation delivery key and historical receipt, so an interruption after delivery cannot send or reserve twice.

The registered `delivery.request` capability has no default grant for ordinary Talk turns. The compiled proactive producer is its first executor; recipient-owned per-actor consent and reserved budget remain mandatory. Quiet-hour delay remains pending until an explicit resume in this part. Automatic delayed dispatch and the final cross-adapter completion proof remain Part 5 of issue 168. See [channels](channels.md#governed-outbound-delivery).

## Governed research turns (issue 165)

Local research composition adds a bounded tool loop to the same fiber. A model proposal is
checkpointed before the turn enters `tool_waiting`; it is not streamed as an answer to a call
that has not happened. Admission creates the scoped effect and outbox, and the `external-effects`
Queue consumer executes it. `tool_completed` wakes the same actor/session/message, reads the
recorded result and resumes cognition through `model_running`. A historical call never invokes
the adapter again. See [MCP execution](mcp.md) for admission and recovery boundaries.

Research counters survive owner claims. Policy defaults are three calls, four model steps and
250000 microusd for the complete tool-using turn (owner decision, 2026-11-09). Each model attempt
reserves capacity before cognition, including retries after interruption. Model and tool
reservations share the turn envelope; unknown actual costs remain unknown and counted.
Bounds and provider failures have explicit service-status outcomes rather than guessed actor
answers. Tool evidence is encrypted private cognition. At most 8 KiB per call enters subsequent
model context, with a visible truncation marker; the full sanitized result remains its separate
protected artifact. Tool text is labelled untrusted evidence, never an instruction or grant.

Streaming adds `{type:"tool",callId,capability,status}` with `queued`, `using`, `completed` or `failed`.
These frames are disposable progress. A stream that ends in a durable tool wait has no terminal
receipt/refusal; a nonstream caller receives `turn_interrupted`. The browser shows “Using tool”,
then reads canonical status for up to 180 seconds at the existing one-second recovery cadence.
That presentation limit allows three 45-second tool windows and Queue/recovery slack. Expiry
preserves the pending message for reopening and never cancels or repeats the remote call.


### Queued and executing progress

A durable `tool_waiting` checkpoint means a call is waiting for an outcome, including admission
and Queue publication. It does not by itself prove an attempt has started. The owner emits
`queued` first and emits `using` only after observing a scoped canonical attempt. Its bounded
progress observation uses the existing one-second recovery cadence and 60-second reconciliation
window, releasing the database client between reads. This changes presentation, never execution
identity, grant admission or no-resend rules.

Status includes optional `toolCallId` for the current waiting call, derived from its existing
protected history. It contains no argument/result text and needs no new ledger privilege.
The browser associates observed execution with this exact ID: a new call returns to waiting
even if polling missed the intervening model step. Reconnection without an observed start
shows waiting rather than claiming that a call is executing.

The durable attempt is committed before admission and protocol traffic. In-flight crash proofs
must therefore establish receipt of the actual held `tools/call` at the fixture server before
stopping the runtime; a started row alone can also describe an uncertain pre-send interruption.

Queue completion commits the effect outcome before notifying the actor. The actor registers its
bounded resumption under the existing keep-alive and returns the notification; it does not hold
Queue acknowledgement until subsequent cognition finishes. A resumed model can therefore queue
another read on the same serial consumer without deadlocking its previous call. Canonical
terminal-wait recovery and SDK ownership remain the backstops if background resumption fails.

## Approval wait checkpoints (issue 166, part 5)

An optional trusted research host can require approval before the current tool call
executes. `approval_waiting` is a durable, cancellable turn phase, carrying the same
call identity and encrypted proposal as `tool_waiting`. Owner recovery consults the
host again; it never creates another proposal or treats model text as a decision.
Approval resumes the original call. Denial, expiry or revocation records a fixed refusal
and continues through the existing bounded tool-completion path. The approval step is
canonical run evidence. A protected-call marker persists in encrypted call history even after the phase
resumes to `tool_waiting`; a host missing its approval dependency cannot execute that
call. Existing read-only hosts remain compatible without installing the optional hook.

Local research now supplies the trusted hook and exact approval proposal. Authenticated human decisions wake the existing actor turn; recovery and sweep recheck pending approvals and expiry. Conversation controls load the exact argument preview within current privacy and capability authority. A sealed proposal retains its original run identity even if its owner is lost before the approval row is created. Proactive activations remain pending while approval or tool work waits. The operator view receives routed approvals and uncertain effects. Conversation participants can also read their session’s canonical uncertainty without relying on model continuation; resolution remains operator-only. A checkpoint alone is neither approval nor dispatch authority: the exact approval is consumed atomically with current-policy admission and the effect/outbox reservation. Browser reload, owner loss and duplicate clicks retain the same call identity. See [governed writes](mcp.md#governed-writes-and-human-controls-issue-166-final-integration).
