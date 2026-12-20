# Decision shadow

Shadow [decisions](../adr/clockgrove-adr-actor-decision-ladder.md) only record choices. [Live cave decisions](../../packages/simulator/docs/private-game.md#host-a-cave-session) affect play.

Code: `packages/application/src/decision-shadow.ts`; gateway adapter `gatewayShadowDecider` in
`apps/runtime/src/decision-shadow.ts`; model call `ModelGateway.decide`
([model gateway](../../packages/model-gateway/docs/model-gateway.md#decide)).

## Live utility decisions

For a physical world command the kernel matches the first declared point in scope whose
trigger holds, with at least two distinct eligible actions. A trusted owner may use the
point's `modelAlias` when its primary `WORLD_MODEL_CONFIG` route uses the Vercel AI Gateway
credential. The gateway checks the per-call reservation against the point's remaining
command budget and applies the host spend cap. Missing routes and credentials leave the
model off. Branches and previews run deterministically.

The owner releases the trial transaction before calling the gateway. A different action
changes the world used to score later menus, so the owner reruns the kernel with the
ordered answers before asking the next question. The committing transaction checks the
whole scored sequence again. A refused, unavailable, uncertain or invalid answer takes
the scored fallback. Rejected text is discarded.

The command receipt's `projectionDelta.utilityDecisions` holds the canonical ordered
subject hashes, offered keys, fallback, accepted model choice and actual resolution. A terminal
`deferred` trial explains where the event budget stopped dispatch. It has no action effect.
`replayUtilityCommand` checks this sequence against the original kernel input without a
gateway. Partition replay folds the resulting committed events. Diagnostic shadow runs
below operate independently and never dispatch actions.

## Declaration

Decision points are pack data under `policy.utility.decisionPoints`
([domain contract](../../packages/domain/docs/utility.md#decision-points)).
`decisionShadowDeclarations(policy)` returns them with the ambiguity declaration, or `undefined`
(tier off).

- **Sampling.** The kernel requests planning under the pack’s `ambiguity` rule. An operator’s
  `samplingMargin` overrides it, sampling top-two gaps within the raw margin. Failing both, the
  kernel tries the optional `novelty` rule.
- **Classification.** Gaps within `cohortMargin` (a raw bigint or `{maxMarginBp}` relative to
  the best score) qualify. Fallback: `samplingMargin`, the ambiguity score-margin bound, then
  unclassified. `utilityMargin.maxMargin` records the effective bound.

## Run

`runDecisionShadow({subjects, declarations, decider})` reads committed `{commandId, trace}`
decisions and returns `DecisionShadowRecord`s without writing the world.

1. Utility decisions need two eligible candidates and a planning request from the trace
   (`planningRequestFor`) or the raw `samplingMargin`.
2. Use the first matching actor or archetype point. `score-margin` requires a top-two `margin`
   within `maxMargin`. `declared-ambiguity` accepts any request.
3. Exceeding per-run `maxCalls` or `maxMicrousd` records `over-budget` with detail `calls` or
   `spend` and skips the call. Unknown cost charges `reservedMicrousd`, else the remaining
   spend budget.
4. The decider chooses among lexically ordered candidate keys and `cant_tell`, seeing the point’s
   candidate features and every `level: "actor"` feature, never scores, ranking or fallback.
   `UTILITY_FEATURE_SCALES` formats shares (`3372/10000 (33.72%)`), flags (`yes`/`no`) and
   durations (`ms`), with a legend of units, ranges and meanings; unscaled features are refused.
5. Outcomes: `picked` (confidence meets `confidenceThreshold`); `low-confidence` (absent or below);
   `cant-tell`; `failed` (gateway failure or unknown label); `over-budget` (`shared-budget`: the
   decider returned `budget_exceeded` before any provider call, using no point budget). Every outcome
   but `picked` keeps the utility choice.

Without a decider (models off) it returns nothing.

`decisionShadowSkips({subjects, declarations})` lists each decision steps 1 and 2 skipped, with
reason `not-utility-tier`, `single-candidate`, `no-ambiguity-condition`, `out-of-point-scope` or
`trigger-not-met`. It calls no model.

## Record

`DecisionShadowRecord` is plain JSON: identity (`pointId`, `requestId`, `signature`, `objectId`, `commandId`, `simulationTime`,
`policyVersion`); `trigger` with its margin; `candidates` (`key`, `score`, shown `features`, all
strings); `utilityChoice`; `utilityMargin` (top-two gap, `maxMargin`, null without a bound,
`withinDeclaredMargin`); `shadow` (`status`, `choice`, `confidenceBp`, `detail`); model alias,
threshold, `model`, `latencyMs`, `costMicrousd` (null when unknown); and `llm`, `{status: "not-run"}`,
reserved for an LLM planning choice.

The `signature` (tag `clockgrove-decision-signature-v3`) hashes:

- the point ID;
- the actor, or its archetype when `signatureScope` is `archetype`;
- the sorted candidate option IDs and the utility choice;
- the margin bucket (`none`, `small` or `large`, by the point's `marginBuckets`), also stored as
  `marginBucket`;
- the band of each actor-level feature: the quarter (`0` to `3`) of its range, or `yes`/`no`.

Scores, features, label, confidence, latency and cost are unhashed: a repeat signature is a recurring
situation, not an exact match.

## Journal

`journalDecisionShadow` appends the record as one `DecisionShadowRecorded` event (schema 2,
`operator_evidence`). Its trusted command `trusted:decision-shadow:<digest>` derives from
request, actor, time and point; no projection delta. An exact retry answers from the stored
receipt. Partition replay ignores the event type and never calls a model.

## Report

`decisionShadowReport(records, skips)` gives per point decisions, answered, agreed, agreement rate,
low-confidence, `cant-tell`, failed and over-budget counts; total and unknown cost; mean, p50 and p95
latency (nearest rank, as `decisionShadowLatency` computes); `withinMargin`, `outsideMargin` and
`unclassifiedMargin` agreement; `skipped` per reason; up to ten differing examples; and `review`,
signatures seen twice or more where the tier disagreed, abstained or fell below the threshold.

Agreement is with the deterministic policy, not accuracy. Summaries count answers,
low-confidence included, abstentions and failures apart. An uncalled over-budget record has
no unknown cost.

The [offline shadow command](../runbooks/runtime.md#offline-decision-shadow-day)
(`pnpm shadow:decision`) runs a pack and a labelled native-scored reference set under one spend
cap. It samples broadly, classifies by the pack's declared margin, and reports each set's
latency apart. The reference report adds expected picks, reasons, coverage and accuracy; labels
never reach the model.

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
`beliefCheckShadowReport` gives Choice and Boolean agreement, the five outcome counts, latency and
measured or unknown cost; `node scripts/belief-check-shadow-report.mjs payloads.json` runs it on
exported payloads. A scripted native test compares state hashes and belief revisions with
shadow off and on.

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

`wakeTriageReport` compares each decision with what the turn produced. A turn is material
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
`ModelGateway.decide`; configured alias and model). Except [live crisis referral](#live-crisis-referral),
it changes no message or reply. The judge sees only the current authorized message, never the actor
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
- Each human Talk turn first makes one decide call (`judgeCrisisReferral`):
  `intent`/`none`/`cant_tell`, questions `self_harm_intent` and `self_harm_encouragement`. Only
  `intent` at or above the threshold refers; encouraging others, fiction and in-world peril are `none`. Late, failed, abstaining, low or over-ceiling is `unjudged`.
- A deadline (default 1.5 s, maximum 5 s) bounds the delay; cost is capped before dispatch.
- The fiber stores the decision once (`referral_checked`, `referral`); one holder reserves
  the call (`referral_dispatched`). Without trusted context the turn stays open. The message is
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
