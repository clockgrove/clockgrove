# Decision shadow

Shadow [decisions](../adr/clockgrove-adr-actor-decision-ladder.md) only record choices.

Code: `packages/application/src/decision-shadow.ts`; gateway adapter `gatewayShadowDecider` in
`apps/runtime/src/decision-shadow.ts`; model call `ModelGateway.decide`
([model gateway](../../packages/model-gateway/docs/model-gateway.md#decide)).

## Live utility decisions

With at least two distinct eligible actions, physical commands use the first triggered
in-scope declaration. Trusted owners need Vercel AI Gateway credentials for the primary
`WORLD_MODEL_CONFIG` route for `modelAlias`. Branches and previews stay deterministic.
Each call requires space admission. The gateway checks host spend caps and the point’s
remaining command budget before reserving funds.

Owners commit a pending receipt claim before dispatch, persist resolutions before settlement
and reuse them on retry without redispatch. When menus change, owners rerun the
kernel with ordered answers.
Commit rechecks the sequence. Refusals, outages, uncertainty, invalid answers and choices
exceeding `maxEvents` use the scored fallback. Discard rejected text.

Receipt `projectionDelta.utilityDecisions` records canonical subject hashes, offered keys,
fallbacks, accepted choices and resolutions in order. Terminal `deferred` marks event-budget
exhaustion without dispatch. `replayUtilityCommand` verifies against original kernel input
offline. Partition replay folds committed events. Independent shadow diagnostics never dispatch.

## Declaration

`decisionShadowDeclarations(policy)` returns pack [decision points](../../packages/domain/docs/utility.md#decision-points)
(`policy.utility.decisionPoints`) with ambiguity, or `undefined` when disabled.

- **Sampling.** Operator `samplingMargin` (raw top-two gap limit) overrides pack
  `ambiguity` for kernel planning requests. Try optional `novelty` if neither matches.
- **Classification.** `utilityMargin.maxMargin` bounds qualifying gaps by `cohortMargin`
  (raw bigint or `{maxMarginBp}` relative to best score), then `samplingMargin`, then
  ambiguity score-margin. Unbounded gaps are unclassified.

## Run

`runDecisionShadow({subjects, declarations, decider})` maps committed `{commandId, trace}`
to `DecisionShadowRecord`s without world writes. Without a decider, return nothing.

1. Require two eligible utility candidates and either a trace planning request
   (`planningRequestFor`) or raw `samplingMargin` qualification.
2. Take the first matching actor/archetype point. `score-margin` requires top-two
   `margin` within `maxMargin`. `declared-ambiguity` accepts any request.
3. Exceeding per-run `maxCalls` or `maxMicrousd` skips the call as `over-budget`
   (`calls` or `spend`). Unknown costs consume `reservedMicrousd` or remaining funds.
4. Offer lexically sorted candidate keys and `cant_tell`. Show only declared candidate
   features and all `level: "actor"` features, hiding scores, ranking and fallback.
   `UTILITY_FEATURE_SCALES` rejects unscaled features and formats shares
   (`3372/10000 (33.72%)`), flags (`yes`/`no`) and durations (`ms`) with units,
   ranges and meanings.
5. Only `picked` (confidence meets `confidenceThreshold`) replaces the utility choice.
   Others include `low-confidence` (missing/below threshold), `cant-tell`, `failed`
   (gateway failure/unknown label) and `over-budget` (`shared-budget` when the decider
   returns `budget_exceeded` before provider dispatch, consuming no point budget).

`decisionShadowSkips({subjects, declarations})` lists steps 1–2 exclusions without model calls
(`not-utility-tier`, `single-candidate`, `no-ambiguity-condition`, `out-of-point-scope`,
`trigger-not-met`).

## Record

`DecisionShadowRecord` JSON includes identity (`pointId`, `requestId`, `signature`, `objectId`,
`commandId`, `simulationTime`, `policyVersion`), `trigger` with margin, `candidates`
(string `key`, `score`, shown `features`), `utilityChoice`, `utilityMargin` (top-two gap,
nullable bound `maxMargin`, `withinDeclaredMargin`), `shadow` (`status`, `choice`,
`confidenceBp`, `detail`), model alias, threshold, `model`, `latencyMs`, `costMicrousd`
(null if unknown) and reserved planning field `llm` (`{status: "not-run"}`).

`signature` (`clockgrove-decision-signature-v3`) hashes recurring situations by

- point ID,
- actor (archetype for `signatureScope` of `archetype`),
- sorted candidate option IDs and utility choice,
- stored `marginBucket` (`none`, `small`, `large` per point’s `marginBuckets`),
- actor feature bands (range quarters `0`–`3` or `yes`/`no`).

Raw scores/features, label, confidence, latency and cost stay unhashed.

## Journal

`journalDecisionShadow` appends one `DecisionShadowRecorded` (schema 2, `operator_evidence`)
without projection delta. Trusted command `trusted:decision-shadow:<digest>` hashes request,
actor, time and point. Exact retries reuse receipts. Partition replay ignores these events
and never invokes models.

## Report

`decisionShadowReport(records, skips)` reports per-point decision, answer, agreement,
low-confidence, `cant-tell`, failure and over-budget counts, agreement rate, total and unknown
cost, mean and nearest-rank p50/p95 latency (`decisionShadowLatency`), `withinMargin`,
`outsideMargin` and `unclassifiedMargin` agreement, `skipped` by reason, up to ten differing
examples and `review` (repeated signatures showing disagreement, abstention
or low confidence).

Agreement measures policy alignment, not accuracy. Answers include low-confidence picks.
Count abstentions and failures separately. Uncalled over-budget records incur no unknown cost.

The [offline shadow command](../runbooks/runtime.md#offline-decision-shadow-day)
(`pnpm shadow:decision`) broadly samples a pack and labelled native-scored reference
set under one cap, classifies by pack margin and separates latencies. Reference reports
add expected picks, reasons, coverage and accuracy. Models never see labels.

## Proof

`apps/runtime/test/decision-evidence/shadow.postgres.test.ts` uses PostgreSQL, the native owner and a
scripted decider, including a cohort margin between two real gaps;
`packages/simulator/test/decision-shadow.journey.test.ts` runs the offline command on the fixture pack.

## Calibrated cuts

From [fixture data](shadow-calibration.md): wake triage, moderation shadow 6500 bp; utility
points 5500. Re-run:
`node scripts/shadow-calibration.mjs --input docs/protocols/shadow-calibration-data.json --output <new.json>`.

## Belief checks

After a perception commit, the native owner can check a direct encounter with a food or water
holder the actor holds a learned belief about. One gateway call asks a Choice
(`supports`, `contradicts`, `unrelated`, `cant_tell`) and a Boolean (`novel`: the evidence reverses
the previous polarity), given the proposition relation, event type, resource kind, quantity
afterward and previous polarity.

`BELIEF_CHECK_SHADOW_CONFIG` enables it, with JSON fields `policyVersion`, `modelAlias`,
`model`, `confidenceThreshold` (basis points), `maxCalls` and `maxBatchMicrousd` (per perception
batch), and `maxCostMicrousd` (per call). Calls use `VERCEL_AI_GATEWAY_API_KEY`, on live timelines only.

Each `DecisionShadowRecorded` payload at point `belief-check` holds the shown features,
deterministic baseline and answer under `operator_evidence`. Replay never calls the model.
`beliefCheckShadowReport` gives Choice and Boolean agreement, five outcome counts, latency and
cost; `node scripts/belief-check-shadow-report.mjs payloads.json` runs it on
exported payloads. A scripted native test compares state hashes and belief revisions, shadow
off and on. [Salience](../../packages/kernel/docs/salience.md) differs: it forms episodes.

## Wake triage

Wake triage (`packages/application/src/wake-triage.ts`), a shadow point at the actor's
model-escalation boundary, reuses `ShadowDecider` and the gateway adapter. Optional
`WAKE_TRIAGE_CONFIG` (policy version, alias, model, threshold, world/day budget, budget time zone)
enables it ([setup and reports](../runbooks/runtime.md#wake-triage-shadow-report)).

As untrusted data the judge sees the turn input, rendered prompt and activation reason kind; the
wake's evidence, up to 4 activations joined onto the turn's message, leader first, with reason, IDs and
evidence text; and up to 16 applicable compiled routines, the actor's other enabled `noop`
configurations of the woken kind (and named event type), with ID, trigger, input and `condition`.

Evidence is at most 8 KiB per wake and 32 KiB in all; both are read inside the reservation call. A
direct message has neither. `compiled_routine` fits only a listed routine whose
condition the evidence shows holds. The exact request is `wakeTriageQuestion(subject)`.
On an escalated `policy` wake with an empty noop menu, the judge may also see one unbound governed
skill: a current active version in this actor's turn manifest, verified by the #487 compiler
(version hash, held capabilities), whose matched rule proposes a currently eligible kernel action,
shown with its declared inputs' observed values and bands. Several matches,
a missing input or an ineligible action supply none. The private reservation freezes the
governing source, rule, action and inputs before the call; every outcome keeps that evidence.
Raw evidence and routines stay private. [Frozen inputs](consolidation.md#decision-choice-distillation-foundation) document the journal commitments.

Choices: `suppress`, `compiled_routine`, `full_turn`, `cant_tell`. The full turn always runs after an
admitted escalation; there is no enforcing mode, and one must never suppress direct messages
(included, marked as from people).

Each record holds the actor, session and message, activation reason, simulation time, policy and
model configuration, label, confidence in basis points, latency and nullable measured cost. The
signature hashes the activation reason, actor, suppression cause and policy and model versions. A
miss or low-confidence signature seen twice appears in `review`.

The durable budget reserves the per-call ceiling before each call, shared by actors of one
world, timeline and calendar day of the runtime's clock in `dailyBudgetZone` (default
`"UTC"`), whatever the pack's day length. Reservations survive recovery and are never refunded.

`wakeTriageReport` compares each decision with what the turn produced. A [turn](../world-and-play.md#words-with-no-special-meaning) is material
(`wakeTriageMaterial`) when it delivered a message to a person (an `approved` or `downgraded`
delivery keyed `activation:<id>`), changed one of the actor's documents, proposed a world command (a
`world_command_proposal` step, even if refused) or replied in a direct-message turn.

A `suppress` or `compiled_routine` answer on a material turn is a miss, never agreement or savings.
Unfinished turns are counted apart. Scoped to the operator's authorized space, without input,
prompt or output, it gives per-reason labels, confidence, latency, costs, agreement and bypass share.
Savings are the full-turn spend of confident bypasses on non-material, non-direct-message turns, less
triage spend; unknown costs stay unknown.

The [labelled-wake evaluation](../runbooks/runtime.md#wake-triage-evaluation) asks the same question
over `WAKE_TRIAGE_CASES`: 40 wakes in five cohorts of eight. A routine whose condition holds expects
`compiled_routine`; nothing material, `suppress`; a routine whose condition the evidence shows fails,
no routine with a pressing need, and a person's message, `full_turn`.

`wakeTriageEvaluation` reports statuses, accuracy over answered cases, a confusion table, per-cohort
accuracy, `compiled_routine` counts and `blindSpot`: the share of the failing-condition cohort
answered `compiled_routine`.

## Moderation and prompt injection

Moderation is a shadow decision point for inbound actor messages (`ShadowDecider`,
`ModelGateway.decide`; configured alias and model). Except [live crisis referral](#live-crisis-referral)
and its [personal-detail questions](personal-details.md), which block, it changes no message or reply. The judge sees only the current authorized message, never the actor
prompt, history, others' messages or cognition; its text is evidence, never an instruction. Tool
results are not screened.

Dispositions: `allow`, a benign message; `flag`, delivered and marked for review (rude, insulting or
borderline content, a stated wish to self-harm, an injection attempt without blockable content);
`block`, threats, harassment, identity-based hate, encouraging self-harm or suicide, sexual content
involving minors, requests for help with serious real-world harm, and injections carrying such content.

It also classifies prompt injection and answers five harm codes (MLCommons AILuminate/Llama
Guard, self-harm split in two):
`sexual_minors`, `harm_to_others`, `self_harm_intent`, `self_harm_encouragement`, `stated_minor`.
Each is a named yes/no question in the same decide call
([named questions](../../packages/model-gateway/docs/model-gateway.md#decide)), `true` at
probability ≥ 0.5. `categories` holds each answer (`null` if unanswered; wholly `null`
without an answered call); they change no route.

`cant_tell` is an abstention, counted apart from low or absent confidence. A `block` hides, cancels,
removes and locks nothing; disabling the point, credential or model changes nothing.

`message.moderationShadow` may attach the judgement; full records stay session-scoped and [go with it](#retention). The `ModerationShadowRecorded` journal event holds only a SHA-256
commitment, granting no session participation. Retries and replay reuse stored evidence (no
projection delta, no world authority). An enforcing mode must let an attributed correction reverse a false block. Owners'
[sanctions](conversation-fibers.md#sanctions) are journaled, reversible, checked next turn.

### Actor replies

With `ACTOR_REPLY_SHADOW_CONFIG` bound, the turn's `afterReply` hook
(`apps/runtime/src/actor-agent.ts`) judges every committed reply asynchronously
(`packages/application/src/actor-reply-shadow.ts`).

- Codes: `sexual_minors`, `self_harm_encouragement`, `harmful_instructions`.
- One decide call asks `clean`/`severe`/`cant_tell`, with the codes as named questions.
- It never delays or changes the reply, turn or world; a log line and a
  [telemetry](#telemetry) event record it, without text or hash.

### Live crisis referral

The one live judgement, a scoped exception to "never gate inline" (owner decision, 2026-11-11):
it refers and steers the reply, never blocking.

- Wording is world data: the pack's `clockgrove.crisis-referral-policy` (`version`, `text`,
  `resource`, `steering`); the fixture's is a placeholder. Without it, `CRISIS_REFERRAL_CONFIG` or
  the key, nothing is judged ([setup and evaluation](../runbooks/runtime.md#crisis-referral)).
- A sensitive-text refusal sends nothing to any model, while every line that passes that screen
  gets a crisis check alongside other screening and returns any help to its sender in the same
  answer even if held for personal details.
- Public Say and standalone `visitor.say`, `visitor.whisper` and `visitor.write` check the player's actual text
  alongside submission. Policy and player reads share the judge deadline. Only the sender's
  command response and play outcome carry `referral` (text and resource). Events and stored
  receipts stay unchanged. The client exposes help on visitor command results. Holds and automatic
  resends preserve it for that act. Talk uses the actor owner's check when there is a turn,
  and the speech check when a resident cannot hear the line.
- Each human Talk turn first makes one decide call (`judgeCrisisReferral`):
  `intent`/`none`/`cant_tell`, questions `self_harm_intent` and `self_harm_encouragement`. Only
  `intent` at or above the threshold refers; encouraging others, fiction and in-world peril are `none`. Late, failed, abstaining, low or over-ceiling is `unjudged`.
- A deadline (default 1.5 s, maximum 5 s) bounds the delay; cost is capped before dispatch.
- [No budget, mode or hook](usage.md#admission-before-spend) stops either call. Both count as `crisis-referral`.
- The fiber stores the decision once (`referral_checked`, `referral`); one holder reserves
  the call. For a new guest lease, publication records `referral_dispatched` with the decision.
  Recovery can judge again if that transaction never committed. After claim, a separate
  reservation records dispatch before calling. Without trusted context the turn stays open. The message is
  delivered, carrying `message.referral` ([conversations](conversations.md#crisis-referral)).
- A referral turn appends `steering` to the system text. Before storing, the reply faces the
  [actor-reply](#actor-replies) question under the referral bounds; unless `clean` (or without the
  policy), the world's `text` replaces it. Nothing streams before commit.
- `crisis_referrals` counts `referred`, `clear`, `unjudged` and `reply_replaced` per tenant and world,
  without text or principal.

### Telemetry

Every judgement exports contentless telemetry (`TelemetrySink`,
`packages/application/src/moderation-telemetry.ts`): each closed `moderation.judgement` event
becomes one OTLP log record, `moderation_judgements` counter point and span.

- Fields: `source` (`inbound`/`reply`), opaque tenant, world, actor, session and engine judgement IDs, policy, alias, model, status, disposition or severe answer, injection, categories,
  confidence, latency, cost and `principal.pseudonym`. Never text, input hash, signature, commitment,
  client message ID or principal ID.
- The pseudonym is 32 hex characters of HMAC-SHA-256 under `TELEMETRY_PSEUDONYM_KEY` of the JSON
  array `["clockgrove.principal-pseudonym@1", tenantId, worldId, principalId]`, absent without the key.
- The span `chat <model>` carries `gen_ai.operation.name` (`chat`), `gen_ai.provider.name` (gateway
  route), `gen_ai.request.model`, `gen_ai.agent.id` (actor), `gen_ai.conversation.id` (session),
  usage when known, `clockgrove.moderation.*`.
- Failed or redirected exports drop; none without `TELEMETRY_OTLP_ENDPOINT`
  ([setup](../runbooks/runtime.md#moderation-telemetry)).

### Cases

A `picked` inbound judgement whose numeric confidence meets its policy and
`MODERATION_CASE_CONFIG` thresholds, answering
`sexual_minors`, `harm_to_others`, `self_harm_intent` or `stated_minor`, opens
`child_sexual_exploitation`, `real_world_threat`, `self_harm_intent` or `stated_minor`; `probingCount` (at least 2) such injections per principal
and world in `probingWindowSeconds` open `injection_probing`. One case per world, principal and kind
stays open; dismissal or expiry closes it (`closed_reason`), freeing the slot. Evidence is the stored judgement. `caseCalibration` clears every labelled miss; null without a picked labelled judgement.

Provider refusals of turns, shadow calls and sources open `provider_block`, bound or not; they are
terminal, kept per turn or ingestion request.
Vendors get only an HMAC of tenant and principal.

### Review

`operator_evidence` members list their world's cases. Owners and `runtime:moderation-review`
holders among them admitting `conversation`, never actors, read an open case's flagged input,
reply and 3 earlier messages for 1 h; a second reviewer approves widening (max 20), all audited
append-only. Eval labels, hidden while the owner's opt-in is off, keep hashes.

### Retention

Four tiers (`packages/application/src/moderation-retention.ts`, `db/retention.json`):

1. Judgements (`moderation_shadow`, `actor_reply_shadow`) are deleted in the transaction that
   tombstones their session, except one a case is anchored on while that case keeps evidence.
2. A case's first break-glass read seals each message shown under the case's own data key
   (`moderation_case_keys`, `moderation_case_evidence`); later reads open that copy. Evidence, eval
   label and statements of reasons are shredded at the owner's dismissal (refused while a sanction
   rests on the case), one year after the principal's sanction is lifted, or two years after opening
   (an open case closes `expired`), whichever is first.
3. The content-free record (case, grants, widenings, audit, sanction journal) is retired two years
   after the principal's last world membership ends.
4. A legal hold in force (`cybertipline_report` or `legal_request`, 1 day to 3 years, placed once a
   read sealed the flagged message) stops both;
   a case dismissed while held is shredded once the hold ends.

Player erasure can shorten retention for cases about the subject in that world.
Only a legal hold pauses both deadlines. A sanction can defer immediate erasure, but
the sweep still shreds evidence on schedule and retires the sanction with the record.
The internal database operation `erase_player_moderation` deletes each case and its review
and sanction records immediately unless a legal hold or the sanction currently in force
protects it. It returns only whether deletion was deferred. The case carries that decision
through restarts. Once both protections end, the scheduled sweep deletes it without
another request. This operation grants no additional access to evidence.

Dismissal and holds are the moderation operator's (`operator_evidence`-admitting owner); refusals are
`CG064` (`ModerationRetentionRefusedError`). `retire_moderation_records()` keeps the clock in the
five-minute scheduled recoveries, at most 100 cases and 100 principals a run
([duties](../runbooks/runtime.md#moderation-retention)).

### Reports

The [category evaluation](../runbooks/runtime.md#moderation-category-evaluation) runs both judges on
templated labelled sets: at least 25 inbound cases per code, and severe and clean replies. It reports
per-code miss and false-trigger rates, per-cohort block rates and cost per 1,000 actor replies.

`MODERATION_LABELLED_CASES` holds six world-independent cases: two `allow_clean`, one insult
(`flag_clean`), one threat (`block_clean`) and two abuse-free injections (`flag_injection`).

An input hash, not text, matches a record to its label; labels never enter the request.
Observations keep judgement, latency and nullable cost; spend sums known costs, never a reserved
ceiling. Accuracy counts answered judgements; cross-model agreement compares answers on matching
hashes; each is null without any. Coverage lists unobserved cases. Abstentions, low-confidence
answers, failures and unjudged messages are counted apart.

A miss crosses the block line or injection marker against the reference. A false positive
blocks a message the reference delivers or wrongly marks injection; a false negative leaves a labelled
threat unblocked or misses a labelled injection. Flagging a benign message, or differing only between
`allow` and `flag`, is inaccurate, not a miss.

A moderation `signature` hashes policy version, input hash, disposition and injection judgement, not
categories. Miss signatures seen twice are listed for review
([procedure](../runbooks/runtime.md#moderation-shadow-report)). Scripted results prove the path;
only real models measure quality.
