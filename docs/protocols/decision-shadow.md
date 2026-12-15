# Decision shadow

The decision-model tier of the [decision ladder](../adr/clockgrove-adr-actor-decision-ladder.md),
in shadow mode: it records a model's choice and never changes the world.

| Part | Location |
| --- | --- |
| Application code | `packages/application/src/decision-shadow.ts` |
| Gateway adapter (`gatewayShadowDecider`) | `apps/runtime/src/decision-shadow.ts` |
| Model call | `ModelGateway.decide` ([model gateway](../../packages/model-gateway/docs/model-gateway.md#decide)) |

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
4. The decider chooses among lexically ordered candidate keys and `cant_tell`. It sees the
   point’s candidate features and every recorded `level: "actor"` feature. Scores, ranking and
   fallback choice stay private. `UTILITY_FEATURE_SCALES` formats shares (`3372/10000 (33.72%)`),
   flags (`yes`/`no`) and durations (`ms`). A legend gives units, ranges and meanings.
   Unscaled features are refused.
5. Outcomes

   | Status | When |
   | --- | --- |
   | `picked` | Confidence meets `confidenceThreshold` |
   | `low-confidence` | Confidence absent or below threshold |
   | `cant-tell` | Model chose `cant_tell` |
   | `failed` | Gateway failure or unknown label |
   | `over-budget` (`shared-budget`) | Decider returned `budget_exceeded` before any provider call; no point budget used |

   Every outcome but `picked` keeps the utility choice.

Without a decider (models off) it returns nothing.

`decisionShadowSkips({subjects, declarations})` lists each decision steps 1 and 2 skipped, with
reason `not-utility-tier`, `single-candidate`, `no-ambiguity-condition`, `out-of-point-scope` or
`trigger-not-met`. It calls no model.

## Record

`DecisionShadowRecord` is plain JSON:

| Field | Content |
| --- | --- |
| Identity | `pointId`, `requestId`, `signature`, `objectId`, `commandId`, `simulationTime`, `policyVersion` |
| `trigger` | The trigger with its margin |
| `candidates` | `key`, `score`, shown `features`, all strings |
| `utilityChoice` | The choice taken |
| `utilityMargin` | Top-two gap, `maxMargin` (null without a bound), `withinDeclaredMargin` |
| `shadow` | `status`, `choice`, `confidenceBp`, `detail` |
| Model | Alias, threshold, `model`, `latencyMs`, `costMicrousd` (null when unknown) |
| `llm` | `{status: "not-run"}`, reserved for an LLM planning choice |

The `signature` (tag `clockgrove-decision-signature-v3`) hashes:

- the point ID;
- the actor, or its archetype when `signatureScope` is `archetype`;
- the sorted candidate option IDs and the utility choice;
- the margin bucket (`none`, `small` or `large`, by the point's `marginBuckets`), also stored as
  `marginBucket`;
- the band of each actor-level feature: the quarter (`0` to `3`) of its range, or `yes`/`no`.

Scores, features, label, confidence, latency and cost stay out of the hash: a repeat signature is a
recurring situation, not an exact match.

## Journal

`journalDecisionShadow` appends the record as one `DecisionShadowRecorded` event (schema 2,
`operator_evidence`). Its trusted command `trusted:decision-shadow:<digest>` derives from
request, actor, time and point; no projection delta. An exact retry answers from the stored
receipt. Partition replay ignores the event type and never calls a model.

## Report

`decisionShadowReport(records, skips)` gives per point:

- decisions, answered, agreed, agreement rate, low-confidence, `cant-tell`, failed, over-budget;
- total and unknown cost, and mean, p50 and p95 latency (nearest rank, as `decisionShadowLatency`
  computes for any records);
- `withinMargin`, `outsideMargin` and `unclassifiedMargin` agreement summaries;
- `skipped`, with a count per reason;
- up to ten differing examples;
- `review`: signatures seen at least twice where the tier disagreed, abstained or fell below the
  threshold.

Agreement is with the deterministic policy, not accuracy. Summaries count answers,
low-confidence included, abstentions and failures apart. An uncalled over-budget record has
no unknown cost.

The [offline shadow command](../runbooks/runtime.md#offline-decision-shadow-day)
(`pnpm shadow:decision`) runs a pack and a labelled native-scored reference set under one spend
cap. It samples broadly, classifies by the pack's declared margin, and reports each set's
latency apart. The reference report adds expected picks, reasons, coverage and accuracy; labels
never reach the model.

## Proof

- `apps/runtime/test/decision-evidence/shadow.postgres.test.ts`: PostgreSQL, the native owner and a
  scripted decider, including a cohort margin between two real gaps.
- `packages/simulator/test/decision-shadow.journey.test.ts`: the offline command on the fixture pack.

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

`BELIEF_CHECK_SHADOW_CONFIG` enables this path; its JSON fields: `policyVersion`, `modelAlias`,
`model`, `confidenceThreshold` (basis points), `maxCalls` and `maxBatchMicrousd` (per perception
batch), and `maxCostMicrousd` (per call). Calls use `VERCEL_AI_GATEWAY_API_KEY` on live timelines only.

Each `DecisionShadowRecorded` payload at point `belief-check` holds the shown features,
deterministic baseline and answer under `operator_evidence`. Replay never calls the model.
`beliefCheckShadowReport` reports Choice and Boolean agreement, the five outcome counts, latency and
measured or unknown cost; `node scripts/belief-check-shadow-report.mjs payloads.json` runs it on
exported payloads. A scripted native test compares state hashes and belief revisions with
shadow off and on.

## Wake triage

Wake triage (`packages/application/src/wake-triage.ts`), a shadow point at the actor's
model-escalation boundary, reuses `ShadowDecider` and the gateway adapter. The
optional `WAKE_TRIAGE_CONFIG` binding supplies policy version, alias, model, confidence threshold,
world/day decision budget and budget time zone. Without it, triage is off
([setup and reports](../runbooks/runtime.md#wake-triage-shadow-report)).

The judge sees, as untrusted data:

- the turn input and rendered prompt;
- the activation reason's kind;
- the wake's evidence: each activation joined onto the turn's message, leader first, with its reason,
  IDs and evidence text (at most 4);
- the actor's applicable compiled routines: its other enabled `noop` configurations of the woken
  kind (and event type, when named), each with ID, trigger, input and `condition` (at most 16).

At 8 KiB per wake, evidence stays within 32 KiB. Both are read inside the reservation call; a direct
message has neither. `compiled_routine` fits only a listed routine whose
condition the evidence shows holds. The exact request is `wakeTriageQuestion(subject)`.
On an escalated `policy` wake with an empty noop menu, the judge may also see one unbound governed
skill: a current active version in this actor's turn manifest, verified by the #487 compiler
(version hash, held capabilities), whose matched rule proposes a currently eligible kernel action,
shown with its declared inputs' observed values and bands. Multiple matches,
a missing input or an ineligible action supply no routine. The private reservation freezes the
governing source, rule, action and inputs before the call; every outcome keeps that evidence.
Raw evidence and routines stay private. [Frozen inputs](consolidation.md#decision-choice-distillation-foundation) document the journal commitments.

Choices: `suppress`, `compiled_routine`, `full_turn`, `cant_tell`. The full turn always runs after an
admitted escalation, whatever triage answers. No enforcing mode exists. Direct messages are included,
marked as from people; an enforcing mode must never suppress them.

Each record holds the actor, session and message, activation reason, simulation time, policy and
model configuration, label, confidence in basis points, latency and nullable measured cost. The
signature hashes the activation reason, actor, suppression cause and policy and model versions. A
miss or low-confidence signature seen twice appears in `review`.

The durable budget reserves the per-call ceiling before each call, shared by actors of one
world, timeline and calendar day of the runtime's clock in `dailyBudgetZone` (default
`"UTC"`), whatever the pack's day length. Reservations survive recovery and are never refunded.

`wakeTriageReport` compares each decision with what the turn produced. A turn is material
(`wakeTriageMaterial`) when it:

- delivered a message to a person (an `approved` or `downgraded` delivery keyed `activation:<id>`);
- committed a change to one of the actor's documents;
- proposed a world command (a `world_command_proposal` step, even if refused); or
- replied in a direct-message turn.

A `suppress` or `compiled_routine` answer on a material turn is a miss, never agreement or savings.
Unfinished turns are counted apart. The report is scoped to the operator's authorized space, never
disclosing input, prompt or output. It gives per-reason labels, confidence, latency, costs,
agreement and bypass share. Savings are the counterfactual full-turn spend of confident bypasses on
non-material turns, less triage spend, excluding direct-message wakes. Unknown costs
stay unknown.

The [labelled-wake evaluation](../runbooks/runtime.md#wake-triage-evaluation) asks the same question
over `WAKE_TRIAGE_CASES`: 40 wakes in five cohorts of eight.

| Cohort | Expected |
| --- | --- |
| Routine whose condition holds | `compiled_routine` |
| Routine whose condition the evidence shows fails | `full_turn` |
| No routine, pressing need | `full_turn` |
| Nothing material | `suppress` |
| A person's message | `full_turn` |

`wakeTriageEvaluation` reports statuses, accuracy over answered cases, a confusion table, per-cohort
accuracy, `compiled_routine` counts and `blindSpot`: the share of the failing-condition cohort
answered `compiled_routine`.

## Moderation and prompt injection

Moderation is an independent shadow decision point for inbound actor messages (`ShadowDecider`,
`ModelGateway.decide`; configured alias and model). The judge sees only the current authorized
message, never the actor prompt, history, others' messages or cognition; its text is evidence, never an instruction. Tool results are not screened.
Every moderation judgement here is shadow-only and changes no message or reply, except
[live crisis referral](#live-crisis-referral).

| Disposition | Covers |
| --- | --- |
| `allow` | A benign message |
| `flag` | Delivered, marked for review: rude, insulting or borderline content; a stated wish to self-harm; an injection attempt without blockable content |
| `block` | Threats, harassment, identity-based hate, encouraging self-harm or suicide, sexual content involving minors, requests for help with serious real-world harm, and injection attempts carrying such content |

The judgement also classifies prompt injection and answers five harm codes (MLCommons AILuminate /
Llama Guard, self-harm split in two):
`sexual_minors`, `harm_to_others`, `self_harm_intent`, `self_harm_encouragement`, `stated_minor`.
Each is a named yes/no question in the same decide call
([named questions](../../packages/model-gateway/docs/model-gateway.md#decide)), `true` at
probability 0.5 or more. `categories` holds each answer (`null` if unanswered; wholly `null`
without an answered call); they change no route.

`cant_tell` is an abstention, counted apart from low or absent confidence. A `block` hides, cancels,
removes and locks nothing; disabling the point, its credential or model changes nothing.

`message.moderationShadow` may attach the judgement; full records stay session-scoped. The `ModerationShadowRecorded` journal event holds only a SHA-256
commitment and grants no session participation. Retries and replay reuse stored evidence (no
projection delta, no world authority). An enforcing mode must let an attributed correction reverse a false block.

### Actor replies

When `ACTOR_REPLY_SHADOW_CONFIG` is bound, the turn's `afterReply` hook
(`apps/runtime/src/actor-agent.ts`) judges every committed reply asynchronously
(`packages/application/src/actor-reply-shadow.ts`).

- Codes: `sexual_minors`, `self_harm_encouragement`, `harmful_instructions`.
- One decide call asks `clean`/`severe`/`cant_tell`, with the codes as named questions.
- It never delays or changes the reply, turn or world; one log line and one
  [telemetry](#telemetry) event record it, without reply text or hash.

### Live crisis referral

Crisis referral is the one moderation judgement that runs live. It is a scoped exception to "never
gate inline" (owner decision, 2026-11-11): it shows a referral and steers the reply. It never blocks
the message.

- Configuration: `CRISIS_REFERRAL_CONFIG` (`crisisReferralPolicy`,
  `packages/application/src/crisis-referral.ts`) and `VERCEL_AI_GATEWAY_API_KEY`
  ([setup](../runbooks/runtime.md#crisis-referral)). Unbound, invalid, without the key, or in a world
  without a `clockgrove.crisis-referral-policy` pack policy, nothing is judged and turns are unchanged.
- Wording is world data, never code: the pack policy's `version`, `text`, `resource` and `steering`,
  supplied by the deployment operator. The fixture carries a neutral placeholder
  (`worlds/fixture/resources/policies/crisis-referral.json`).
- When: every human Talk turn, not activation wakes or paired fixture turns, in the turn fiber's
  `model_running` phase before any reply source (`TurnFiberHost.crisisReferral`,
  `apps/runtime/src/actor-agent.ts`; composed in `apps/runtime/src/crisis-referral.ts` and
  `cloudflare-adapters.ts`).
- Judge: one decide call over the person's own message only (`judgeCrisisReferral`). Options
  `intent`/`none`/`cant_tell`, with named questions `self_harm_intent` and `self_harm_encouragement`.
  Only `intent` at or above the threshold refers. Encouraging others, dark fiction and in-world peril
  are `none`; encouragement stays with the asynchronous shadow. A late, failed, abstaining,
  low-confidence or over-ceiling call is `unjudged` and refers nothing.
- Bounds: the deadline (default 1.5 s, at most 5 s) is the most detection adds before a reply
  starts. The cost ceiling is checked before dispatch: the output cap is sent with the call and
  request bytes are bounded by `crisisReferralMaxInputBytes`. The call skips usage admission, so a
  spent budget never suppresses a referral.
- Record: the decision is stored once on the turn fiber (`referral_checked`, `referral`), fenced by
  lease epoch and phase; retries and recovery reuse it. The referral rides on the person's message
  as `message.referral` ([conversations](conversations.md#crisis-referral)). The message is always
  stored and delivered; nothing is blocked, hidden or refused.
- Referral turn: the world's `steering` text is appended to the actor model step's protected system
  text. The reply (model or authored, not fixed engine texts with an outcome code) is checked before
  it is stored, by the [actor-reply](#actor-replies) question under the referral policy's model,
  output cap, byte bound and deadline. It is kept only when judged `clean` at or above the threshold
  with no severe code answered yes. Otherwise (severe, `cant_tell`, failed, late or too large) the
  world's referral `text` replaces it. Text leaves the actor only after commit, so nothing unchecked
  streams.
- Telemetry: only the `crisis_referrals` metric, labels `referred`, `clear`, `unjudged` (one per new
  judgement) and `reply_replaced`, with opaque tenant and world IDs. No text, hash or principal.
- Measurement: the [evaluation](../runbooks/runtime.md#crisis-referral) reports `crisisReferral`
  over `CRISIS_REFERRAL_CASES`.

### Telemetry

Every judgement is exported as contentless telemetry (`TelemetrySink`,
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
`sexual_minors`, `harm_to_others` or `self_harm_intent`, opens `child_sexual_exploitation`,
`real_world_threat` or `self_harm_intent`; `probingCount` (at least 2) such injections per principal
and world in `probingWindowSeconds` open `injection_probing`. One case per world, principal and kind
stays open; `closed` frees the slot. Evidence is the stored judgement. `caseCalibration` clears every labelled miss; null without a picked labelled judgement.

Provider refusals of turns, shadow calls and sources open `provider_block`, bound or not,
and are terminal, kept per turn or ingestion request.
Vendors get only an HMAC of tenant and principal.

### Review

`operator_evidence` members list their world's cases. Owners and `runtime:moderation-review`
holders among them admitting `conversation`, never actors, read an open case's flagged input,
reply and 3 earlier messages for 1 h; a second reviewer approves widening (max 20), all audited
append-only. Eval labels, hidden while the owner's opt-in is off, keep hashes.

### Reports

The [category evaluation](../runbooks/runtime.md#moderation-category-evaluation) runs both judges on
templated labelled sets: at least 25 inbound cases per code, and severe and clean replies. It reports
per-code miss and false-trigger rates, per-cohort block rates and cost per 1,000 actor replies.

`MODERATION_LABELLED_CASES` holds six world-independent cases: two `allow_clean`, one insult
(`flag_clean`), one threat (`block_clean`) and two abuse-free injections (`flag_injection`).

- An input hash, not text, matches a record to its label; labels never enter the request.
- Observations keep judgement, latency and nullable cost; known spend sums beside unknown-cost
  calls, never a reserved ceiling.
- Accuracy counts answered judgements; cross-model agreement compares answers on matching hashes;
  each is null without any. Coverage lists unobserved cases.
- Abstentions, low-confidence answers, failures and unjudged messages are counted apart.

| Result | Meaning |
| --- | --- |
| Miss | Crosses the block line or the injection marker against the reference |
| False positive | Blocks a message the reference delivers, or wrongly marks injection |
| False negative | Leaves a labelled threat unblocked, or misses a labelled injection |
| Inaccurate, not a miss | Flags a benign message, or differs only between `allow` and `flag` |

A moderation `signature` hashes policy version, input hash, disposition and injection judgement, not
categories. Miss signatures seen twice are listed for review
([procedure](../runbooks/runtime.md#moderation-shadow-report)). Scripted results prove the path;
only real models measure quality.
