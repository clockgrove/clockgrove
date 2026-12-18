# Run and step evidence

Each actor cognition attempt has a durable PostgreSQL run with ordered steps. Each
[Talk turn claim](conversation-fibers.md) opens one run. Raw model text stays in protected artifacts. See [conversations](conversations.md).

## Runs and steps

A run (`clockgrove.agent_runs`, `db/schema/07_actors.sql`) records:

- the actor (`actorId`) and the initiator (`principalId`, `personaId`);
- its activation (`conversation_message`) and the session's `inputMessageId`;
- `parentRunId`, `parentStep` and `rootRunId` (itself when it has no parent); a child shares its
  parent's root and session;
- `model`, `promptVersion` and `inputRevision` (the session message count it read);
- `status`, `outcomeCode`, the committed `turn`, a safe `summary`, `startedAt`, `endedAt`;
- `prompt`, its protected model input.

A step (`run_steps`) has a number from 1 and a `kind`: `context_retrieval`, `model_attempt`,
`policy_evaluation`, `policy_shadow`, `tool_proposal`, `approval`, `tool_execution`, `world_command_proposal`, `validation`, `commit` or
`delivery`. It records `status`, `outcomeCode`, model or tool identity, and what it led to: a
`commandId` (followed by the [causal chain](../runbooks/runtime.md)) or an `outputMessageId`. It
records `inputTokens`, `outputTokens` and `costMicrousd` where known; `null` means unknown, not zero.
It holds its protected `input` and `output`.

A Talk attempt without research has three to five steps:

1. `context_retrieval`, written with the run and its context manifest
   ([context assembly](context-assembly.md)).
2. `model_attempt`, by `scripted-fixture-v1` or the route's model. Input is the prompt artifact;
   output is the reply's artifact. The fixture costs `0` with unknown tokens. A resumed attempt's
   model step succeeds with the checkpointed answer.
3. Optional `validation`, when the model proposed a document change: `succeeded`, or `failed` with
   the change set's refusal code. A proposed skill is validated here too
   ([skills](context-assembly.md#skills)): `failed` with `skill_section_missing`,
   `skill_citation_refused`, `skill_capability_not_granted`, `document_too_large` or
   `version_limit_reached`. Optional `world_command_proposal`, when it proposed a capability
   call ([capabilities](capabilities.md#evidence)).
4. `commit`, leading to the reply message (`<messageId>:reply`), written in the same transaction as
   the messages and turn.

## State machines

```text
run:  running → completed | failed | cancelled | abandoned | superseded
step: running → succeeded | failed | cancelled | abandoned | superseded
```

SQL guards apply to every writer:

- A run starts `running`; a finished run or step never changes (`CG020`).
- A run completes only when all its steps have ended.
- Any other disposition closes open steps with the same disposition.
- Steps are added only to a running run, in order.
- Nothing is deleted.

| Disposition | When | `outcomeCode` |
| --- | --- | --- |
| `completed` | Its turn committed | none |
| `failed` | A refusal after the run opened, such as the session closing before commit | the refusal code |
| `abandoned` | An unexpected error; the turn stays open for the next claim | `attempt_failed` |
| `abandoned` | A later claim found it open: its owner was evicted or crashed | `owner_lost` |
| `cancelled` | Its turn was cancelled before commit | `cancel_requested` |
| `superseded` | Reserved; nothing produces it | none |
| `running` | Its turn has not been claimed again since its owner was lost | none |

A late commit of a closed run is refused (`CG020`) and rolls back with its messages. A claim after
the turn committed opens no new run. A run whose owner lost local storage stays `running` until the
participant's next call or a retry of the message
([turn fibers](conversation-fibers.md#known-gaps)).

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

POST v1 with tenant, world, timeline, space and bearer in the body. Requires `runtime:world-inspect` and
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
  a time window `[fromMs,toMs)` in Unix milliseconds. It returns `{calls,nextCursor}`. To continue,
  repeat the filters and pass a non-null `nextCursor` unchanged as `cursor`. Descending call ID and then invocation UUID break ties. Only background cursors include `invocationId` because Talk call IDs are unique per tenant.

Talk records retain call, trace, command, tenant, world, session, run and actor IDs,
`recordedAtMs`, feature, alias, decision, route attempts (requested `model`, reported
`responseModel`, outcome, HTTP status, latency, time to first text in `firstByteMs`,
tokens, cost), `costMicrousd` (null if
unknown), `reservedMicrousd` and request/output hashes without text until session retirement.
Absent commands resolve from the run or checkpointed reply’s retry, otherwise null.
Calls bind before dispatch and settle despite cancellation. Evidence and breaker failures log
`model_call_evidence_not_recorded` and `breaker_transitions_not_recorded` independently.

Background calls use the same search and evidence fields. The world system principal appends
one immutable row per invocation to `clockgrove.feature_model_calls` for the life of the world.
The feature names are `wake-triage`, `moderation-shadow`, `belief-check-shadow`, `policy-shadow`,
`consolidation`, `graph-extraction` and `qualification-demo`. Repeated job calls retain their
gateway call ID. Unavailable actor, session and run IDs are null. Autonomous calls have a trace
and a null command. Only Talk resolves commands through proposals. For decisions, `decision`
reports the outcome, the single route includes the measured usage and latency, and
`label`, `confidence` and `providerCalled` describe the result. Unavailable measurements and
the absent decision output hash are null.

Participants read/write their sessions’ runs. `operator_evidence` permits tenant-wide database
reads. Routes restrict results to authorized worlds, timelines and spaces (the session-opening space for Talk).

## Limits and retention

| Limit | Value |
| --- | --- |
| Runs per session (`MAX_SESSION_RUNS`) | 2,000 (four attempts for each of 500 turns) |
| Steps per run | 32 |
| Runs per walk, per search page | 100 |

A Talk past the run limit answers `409 conversation_full`. Runs and steps retire with their
session's conversation data (`db/retention.json`).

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
- The `Research evidence:` line lists the cited calls. With none cited, it lists calls that
  succeeded or were simulated, never refused, failed or uncertain ones. With none of those, there is
  no line.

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
