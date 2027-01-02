# Run and step evidence

Each [Talk claim](conversation-fibers.md) opens a PostgreSQL cognition run with ordered steps.
Protected artifacts hold raw model text. See [conversations](conversations.md).

## Runs and steps

A run (`clockgrove.agent_runs`, `db/schema/07_actors.sql`) records:

- the actor (`actorId`) and the initiator (`principalId`, `personaId`);
- its activation (`conversation_message`) and the session's `inputMessageId`;
- `parentRunId`, `parentStep` and `rootRunId` (itself when it has no parent); a child shares its
  parent's root and session;
- `model`, `promptVersion` and `inputRevision` (the session message count it read);
- `status`, `outcomeCode`, the committed `turn`, a safe `summary`, `startedAt`, `endedAt`;
- `prompt`, its protected model input.

Steps (`run_steps`) start at 1. Each records `kind`, `status`, `outcomeCode`, model/tool
identity, protected `input` and `output`, resulting `commandId` ([causal chain](../runbooks/runtime.md))
or `outputMessageId`, and `inputTokens`, `outputTokens`, `costMicrousd` (null when unknown).

Talk without research records three to five steps in order.

1. `context_retrieval` accompanies the run and [context manifest](context-assembly.md).
2. `model_attempt` links prompt and reply artifacts for the route's model or
   `scripted-fixture-v1` (zero cost, unknown tokens). Resumption succeeds with the checkpointed answer.
3. Document proposals trigger `validation` (`succeeded` or `failed` with refusal code).
   [Skill](context-assembly.md#skills) failures include `skill_section_missing`,
   `skill_citation_refused`, `skill_capability_not_granted`, `document_too_large` or
   `version_limit_reached`. [Capability calls](capabilities.md#evidence) trigger `world_command_proposal`.
4. `commit` links the reply (`<messageId>:reply`) atomically with messages and turn.

Other step kinds include `policy_evaluation`, `policy_shadow`, `tool_proposal`, `approval`,
`tool_execution` and `delivery`.

## State machines

```text
run:  running → completed | failed | cancelled | abandoned | superseded
step: running → succeeded | failed | cancelled | abandoned | superseded
```

Only `running` (initial) runs accept ordered steps. Completion requires closed steps.
Other terminal states propagate to open steps. Finished rows are immutable (`CG020`). Nothing is deleted.

| Disposition | When | `outcomeCode` |
| --- | --- | --- |
| `completed` | Its [turn](../world-and-play.md#words-with-no-special-meaning) committed | none |
| `failed` | Post-opening refusal (e.g. session closed before commit) | the refusal code |
| `abandoned` | An unexpected error; the turn stays open for the next claim | `attempt_failed` |
| `abandoned` | Reclaimed after owner eviction or crash | `owner_lost` |
| `cancelled` | Its turn was cancelled before commit | `cancel_requested` |
| `superseded` | Reserved; nothing produces it | none |
| `running` | Awaiting reclaim after owner loss | none |

Late commits roll back with their messages (`CG020`). Committed turns cannot reopen.
After local storage loss, runs stay `running` until the participant calls again or retries
the message ([turn fibers](conversation-fibers.md#known-gaps)).

## Protected payloads

The prompt (the assembled context, [context assembly](context-assembly.md#context-assembly)) and the
reply are AES-256-GCM artifacts in the [artifact store](../runbooks/database.md#artifact-store).

| Payload | Artifact | Class |
| --- | --- | --- |
| Prompt | `<sessionId>:prompt:<runId>` | `conversation`, or `private_cognition` when it includes any actor document |
| Reply | The reply message's own artifact | `conversation` |

A `private_cognition` prompt's text is never copied into a `conversation` artifact. The run's
`prompt_privacy_class` and the model step's `input_privacy_class` carry the class. A Talk past the
run limit is refused before its prompt is stored.

## Inspector API

POST v1 with tenant, world, timeline, space and a bearer header. Requires `runtime:world-inspect` and
`operator_evidence` (`403 authorization_refused`). All reads share the inspector limit
(`429 inspection_rate_limited`) and audit (`inspector_accesses`, subject `agent-runs`).
Missing `ARTIFACT_KEYRING` returns `503 inspector_unavailable`.

`/v1/runtime/runs/inspect` accepts one entry and returns `{entry,runs}` with steps, oldest first,
up to 100 runs across matching causal trees (`404 run_not_found` when no run matches within this world timeline).

- `runId` identifies one run.
- `commandId` finds its proposing run.
- `sessionId` with `turn` finds every attempt at the input message.
- `sessionId` with `messageId` finds the run that read or produced the message.

Only session participants cleared for both `conversation` and the payload class (including
`private_cognition`) see text. Others receive `{artifactId,privacyClass,text:null}`.
Conversation-only participants see context manifests (path, version, hash, token estimate,
decision, rule), never manifest text.

Optional `breakerTransitions` lists changes oldest first: `routeId`, `alias`, `from`, `to`
(`closed`, `open`, `half_open`), `consecutiveFailures`, `recordedAt`. Participants append
immutable `clockgrove.model_breaker_transitions` immediately after calls (32 steps × 16
transitions = 512/run). Participants and inspectors can read them.

Both searches return newest first, `limit` 1–100 (default 100).

- `/v1/runtime/runs/search` filters by `actorId`, `sessionId`, `status`, returning `{runs}`
  without steps, artifact IDs or text.
- `/v1/runtime/model-calls/search` intersects optional `traceId`, `commandId`, `runId` and
  a time window `[fromMs,toMs)` in Unix milliseconds. Returns `{calls,nextCursor}`.
  Reuse filters and non-null `nextCursor` as `cursor`. Ties sort by descending call ID,
  then invocation UUID. Only background cursors include `invocationId`. Talk IDs are tenant-unique.

Set `feature` to `decision` for bounded decisions. Opaque receipt IDs break ties.
Results include `requestSha256`, `privacyClass` and `text`. Reading text requires session participation
(where applicable), `conversation` and, for private context, `private_cognition`. Others see `"redacted"`. A withheld decision or reported input has `withheldReason`.
Reports use `wordsWithheldReason` for withheld player words. Run walks give
`promptWithheldReason` on the run and `inputWithheldReason` or `outputWithheldReason`
on the step, with `modelCallIds` for recorded calls. Reasons identify the missing
participant, owner or privacy right, or erased material.
`text.request` contains hashed UTF-8 JSON (alias, policy version, state, question, optional named
questions and versioned prompt name). `text.answer` is null on failure. Named answers appear in
`text.answers`. Encrypted decisions retire with sessions like Talk prompts. Sessionless belief and
consolidation checks follow world evidence retention.

Talk records retain call, trace, command, tenant, world, session, run and actor IDs,
`recordedAtMs`, feature, alias, decision, route attempts (requested `model`, reported
`responseModel`, outcome, HTTP status, latency, time to first text in `firstByteMs`,
tokens, cost), `costMicrousd` (null if
unknown), `reservedMicrousd` and request/output hashes without text until session retirement.
Absent commands resolve from the run or checkpointed reply’s retry, otherwise null.
Calls bind before dispatch and settle despite cancellation. Evidence and breaker failures log
`model_call_evidence_not_recorded` and `breaker_transitions_not_recorded` independently.

The same search covers `wake-triage`, `moderation-shadow`, `crisis-referral`, `reply-judge`, `belief-check-shadow`, `policy-shadow`,
`consolidation`, `graph-extraction` and `qualification-demo`. The world system principal appends
one immutable `clockgrove.feature_model_calls` row per invocation. `moderation-shadow` and
`crisis-referral` rows go with their session, others with their world. Missing actor/session/run IDs are null. Autonomous calls
carry traces and null commands. Only Talk resolves proposals. Decisions add `label`,
`confidence` and `providerCalled`, outcome in `decision` and usage/latency on one route.
Unavailable measurements and decision output hashes are null.

Participants read/write their sessions’ runs. `operator_evidence` permits tenant-wide database
reads. Routes restrict results to authorized worlds, timelines and spaces (the session-opening space for Talk).

See [model costs and previews](model-costs.md).

## Limits and retention

| Limit | Value |
| --- | --- |
| Runs per session (`MAX_SESSION_RUNS`) | 2,000 (four attempts for each of 500 turns) |
| Steps per run | 32 |
| Runs per walk, per search page | 100 |

Excess Talk attempts return `409 conversation_full`. Runs and steps retire with sessions (`db/retention.json`).

## Research evidence

A research run can hold several `model_attempt` steps around `tool_proposal` and `tool_execution`.
Tool steps carry optional `toolEvidence`: `callId`, `effectId`, `grantId`, the result artifact
reference, status and queue latency in milliseconds (or null). These are metadata, not content.

A `world_command_proposal` step carries optional `capabilityEvidence`
(`run_steps.capability_evidence`): the deciding `grant` (`capability`, `callsPerTurn`,
`requiredRuntimeGrant`, or `null`), bounded JSON `arguments` and `result`. A refusal's result is
`{ refused: <code> }`. `document.write` records path, byte length and SHA-256, never content.
Evidence whose stored jsonb text (`capability_evidence::text`, with a space after each `:` and `,`)
exceeds 16 KiB keeps its grant and replaces arguments and result with `{ truncated: true }`.

Citations in a final reply:

- `[tool:<callId>]` naming a recorded call stays; any other `[tool:...]` becomes
  `[unverified tool citation]`.
- `Research evidence:` lists cited calls, falling back to successful or simulated calls.
  Omit the line when both lists are empty.

A client's tool-evidence view enters `/v1/runtime/runs/inspect` by session and input message, under
the ordinary inspector grant and ceiling. Metadata access never grants artifact reads.

Call, model-step and spend reservations survive attempts; a lost owner cannot reset them. A fixed
research service failure ends the run `failed`, keeps the output message and releases the turn.
Empty, non-printable or oversized capability names are rejected before a tool wait.

## Approval checkpoint evidence

The approval hook checkpoints the tool call in `approval_waiting` and records an `approval` step
linking the same call and effect as the proposal. Argument bytes stay in encrypted artifacts.
Denial, expiry or revocation appears as a fixed tool refusal in the tool-execution evidence. The
effect intent and attempt record dispatch and result. A resolved uncertain attempt stays uncertain,
and an approved retry has its own call and effect identity.

## Deterministic policy evidence

The run writer records one model-free `policy_evaluation` step per tenant and activation,
including on retry. Its `evaluationId` is `policy-evaluation:` plus the SHA-256 of the canonical
activation ID. Its private input retains the artifact, binding version, frozen manifest, evaluation
and result hash. Inspectors without payload access see the artifact ID only. Recording succeeds for
all outcomes: `evaluated`, `novel`, `stale`, `expired` and `retired`. Policy proposals require
ordinary command validation and the transaction’s allowing authority decision.

Pack sampling can add one `policy_shadow` step per policy answer. Its private input references the
evaluation. Its private output retains fresh candidate features, options, model outcome and
comparison (`agreeing`, `disagreeing` or `failed`). Only the policy proposal can commit. The
durable claim prevents repeat calls on recovery. Run abandonment closes unfinished shadows.

Policy comparisons at `POST /v1/runtime/why/counterfactual` require inspection, authorship and private source access. Supply the run, evaluation, child preview and one intervention. Only the preview records comparison evidence.

## Living client reports

With `LivingWorldClient` from `@clockgrove/client`, pass `report` in the options of any play method.
For any `play_*` tool, including app-only tools, use
`play.callTool(name, args, report)` for the raw MCP answer. Optional report
failures leave the tool's result alone. Entry tools report in the world entered,
or under the admitted token on refusal. Over-budget calls store no report.
Use a new UUID per request and reuse it on retries. The first receipt wins for that
player across the tenant, even if a refused entry later succeeds elsewhere. For example:

```ts
const report = {
  reportId: crypto.randomUUID(), tool: "walk", app: "storyteller", version: "1",
  words: "Go north",
  modelCalls: [{
    feature: "parse", requestedModel: "a", servedModel: "b",
    inputTokens: 12, outputTokens: 2, costUsd: null, latencyMs: 15, firstTextMs: 10
  }]
};
await play.act(token, { action: {kind: "go", exit: "north"}, report });
```

To include calls made after receiving the answer, start with an empty
`modelCalls` if necessary. Use the token for that world and the same report ID.
After an entry retry succeeds in another world, its token can extend the first
receipt while you still have command or private entry access in the original world.
After passage you can use the returned token while you still have command
access in the departure space. Calls stay with the original receipt there.
An ambiguous report ID is refused.
A report accepts up to three additional batches. Give each a fresh UUID.
Retries with an accepted UUID still succeed at the limit and count only once.
A fourth distinct batch is refused in full. A batch can also supply
`elapsedMs` and `answerBytes`, even with an empty `modelCalls`. The first
value supplied for each measurement wins.

```ts
await play.appendCalls(token, {
  reportId: report.reportId, batchId: crypto.randomUUID(), modelCalls: laterCalls
});
```

This sends only the token to `play_act` and the batch in
`_meta["clockgrove.dev/append-model-calls"]`. The calls count in the original
request's time window. Watchers can submit and extend their own reports.
Report-only requests return a refusal if the report cannot be accepted.

When interpretation fails, use `await play.notUnderstood(token, report)` instead.
This sends only the token to `play_act`, with the report in MCP request
`_meta["clockgrove.dev/client-report"]` as on all play tools.
It submits no act and reads no perceptions. Words are optional on ordinary reports.
The runtime checks reported words under the world’s [personal-details policy](personal-details.md) before storing the report, even when no act follows.
Send only provider-reported USD or null. Never estimate costs. Use null for
unknown served model or first text time. Omit credentials and replies.
Optional `elapsedMs` and `answerBytes` measure the whole answer from request to
completion and its UTF-8 size. A call may include `input: {privacyClass, text}`
with the exact prompt. Use `conversation` or, for private actor material,
`private_cognition`. The same safety checks apply to appended inputs.

Add `clientReports: {}` to model call search with optional time bounds and limit.
Alongside engine calls, `clientReports.reports` lists the space's reports newest first,
with operation, persona and recording time. App reports say `reportedBy: "client"`.
Successful pass transfers say `reportedBy: "runtime"` and
`operation: "carried-on"`. For older reports
pass non-null `nextBefore` as `clientReports.before`. Only an owner with conversation access can read words and inputs.
Private cognition also requires that category. Withheld text reads `redacted`
and `wordLength` counts UTF-16 code units. An act report names the `act`,
`commandId`, `outcome` (including `done`, `refused` or `won`), `code`, `rule`,
`points` and first `journalPosition` when available. A waiting act shows its settled outcome.
A referee refusal includes the known rule even when the command committed.
Waits and sleep include points earned as time passed and the player's own `endings`
when a game ended, drawn from the journal. These reports expire with the timeline and never
enter engine costs, reservations or usage. The [cost query](model-costs.md)
includes their calls and breaks them out under `clientReports`.
