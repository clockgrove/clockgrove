# Run and step evidence

Every cognitive attempt the runtime makes for an actor has one durable run in PostgreSQL. A run
holds ordered steps; each run and step reaches exactly one terminal disposition. Raw model input and
output are protected artifacts; metadata never holds raw text. Each claim of a Talk turn by its
owner is one run ([conversations](conversations.md), [turn fibers](conversation-fibers.md)).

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

Both routes are `POST`, version 1, with the scope (tenant, world, timeline, space) and bearer in the
body. They need `runtime:world-inspect` and the `operator_evidence` category; otherwise
`403 authorization_refused`. Every access is audited in `inspector_accesses` (subject `agent-runs`)
and shares the inspector rate limit (`429 inspection_rate_limited`). Without `ARTIFACT_KEYRING`
both answer `503 inspector_unavailable`.

`/v1/runtime/runs/inspect` takes exactly one entry: `runId`, `commandId`, `sessionId` with `turn`,
or `sessionId` with `messageId`. It answers `{ entry, runs }`: every run of the causal trees the
entry reaches, with steps, oldest first, at most 100.

- A turn reaches every attempt at its input message.
- A message reaches the run that read it or produced it.
- A command reaches the run whose step proposed it.
- An entry that reaches no run of the world timeline answers `404 run_not_found`.

Payload `text` is shown only to a participant of the run's session whose ceiling holds
`conversation` and the payload's class; a `private_cognition` prompt needs both. A conversation-only
participant still reads the turn's context manifest (path, version, hash, token estimate, decision,
rule), never its text. Everyone else gets `{ artifactId, privacyClass, text: null }`.

A run whose model call changed a route's breaker carries `breakerTransitions`, oldest first, absent
when none: `routeId`, `alias`, `from`, `to` (`closed`, `open`, `half_open`), `consecutiveFailures`,
`recordedAt`. Each is an immutable row of `clockgrove.model_breaker_transitions`
(`db/schema/11_effects.sql`), written by the participant right after the call. The participant or an
`operator_evidence` inspector can read it. A run holds at most 512 rows (32 steps × 16 transitions a
call). A failed write logs `breaker_transitions_not_recorded` and keeps the paid answer.

`/v1/runtime/runs/search` filters by `actorId`, `sessionId` and `status`, `limit` 1 to 100 (default
100), newest first. It answers `{ runs }` of metadata only: no steps, artifact IDs or text.

Row security: a session's participant writes and reads its runs. A member whose ceiling holds
`operator_evidence` reads every run of the tenant; the routes add world, timeline and space scope.
An inspect grant for one space walks only runs of sessions opened in that space.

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

The existing run step writer records a `policy_evaluation` step with no model calls. Its
`evaluationId` is `policy-evaluation:` followed by the SHA-256 of the canonical activation ID.
The tenant and evaluation ID are unique across attempts. A retry reads the existing record,
including after its run finishes; it does not append another step. The private-cognition input
artifact holds the compiled artifact, binding version and frozen input manifest with the
bound evaluation and result hash. Inspectors without the participant privacy ceiling see its
artifact ID but cannot read the payload. Outcomes are `evaluated`, `novel`, `stale`, `expired`
or `retired`; all are succeeded recording steps, including abstentions and invalidations.

This evidence does not authorize a command. Policy proposals still require the ordinary
command validator and its transaction's allowing authority decision.

Policy-answered wakes may add one `policy_shadow` step. Its private input artifact cites the original evaluation; its private output retains independent fresh candidate features, options, model outcome and `agreeing`, `disagreeing` or `failed` comparison. Sampling is declared by the pack learning policy. Shadow proposals never commit. A durable claim precedes the call, so recovery never repeats an interrupted provider attempt; ordinary run abandonment closes an unfinished shadow.
