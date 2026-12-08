# Decision shadow

The decision-model tier of the [decision ladder](../adr/clockgrove-adr-actor-decision-ladder.md),
in shadow mode: it records what a model would choose and never changes the world.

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

Sampling and classification are separate:

- **Sampling.** The `ambiguity` declaration decides where the kernel raises a planning request. An
  operator's raw `samplingMargin` replaces it: a decision whose top-two gap is at most it is
  sampled. An optional `novelty` declaration is tried when neither raises a request.
- **Classification.** A record is within the margin when its top-two score gap is at most
  `cohortMargin`, else outside. `cohortMargin` is a raw gap (bigint) or `{maxMarginBp}`, basis points
  of the record's best score. Without it, `samplingMargin` classifies when given, else the
  ambiguity's score-margin bound. With none of them, records are unclassified. `utilityMargin.maxMargin` is the bound applied to that record.

## Run

`runDecisionShadow({subjects, declarations, decider})` takes committed decisions
(`{commandId, trace}`) and returns `DecisionShadowRecord`s. It never writes the world.

1. A decision that is not utility-tier, or has fewer than two eligible candidates, gets no record.
   Otherwise the request is re-derived from the trace (`planningRequestFor`, or the raw
   `samplingMargin`); no request means no record.
2. The first point whose actor or archetype scope matches and whose trigger holds is used.
   `score-margin` needs the request's top-two `margin` within the point's `maxMargin`;
   `declared-ambiguity` takes any request.
3. A point over its per-run `maxCalls` or `maxMicrousd` records `over-budget` (detail `calls` or
   `spend`) with no call. An unknown cost counts at the call's `reservedMicrousd`; without one it
   exhausts the point's spend budget.
4. The decider gets a bounded choice among candidate action keys plus `cant_tell`. It sees only the
   point's candidate features and the actor's recorded state (every `level: "actor"` feature).
   - Every value is shown with its scale from `UTILITY_FEATURE_SCALES`: a share as
     `3372/10000 (33.72%)`, a flag as `yes`/`no`, a duration in `ms`. A closing legend gives each
     feature's unit, range and meaning.
   - A feature without a declared scale is refused, never shown bare.
   - Candidate keys are in lexical order. Utility scores, the fallback choice and ranking are never
     sent.
5. Outcomes:

   | Status | When |
   | --- | --- |
   | `picked` | Confidence at or above `confidenceThreshold` |
   | `low-confidence` | A candidate below the threshold, or no confidence |
   | `cant-tell` | The model chose `cant_tell` |
   | `failed` | Gateway failure or an unknown label |
   | `over-budget` (`shared-budget`) | The decider answered `budget_exceeded` before any provider call; uses none of the point's budget |

   Every outcome but `picked` falls back to the utility choice, already taken.

With no decider (models off) it returns nothing.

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
| `llm` | `{status: "not-run"}`: the slot for an LLM planning request's choice |

The `signature` (tag `clockgrove-decision-signature-v3`) hashes:

- the point ID;
- the actor, or its archetype when `signatureScope` is `archetype`;
- the sorted candidate option IDs and the utility choice;
- the margin bucket (`none`, `small` or `large`, by the point's `marginBuckets`), also stored as
  `marginBucket`;
- the band of each actor-level feature: the quarter (`0` to `3`) of its range, or `yes`/`no`.

Scores, features, label, confidence, latency and cost stay out of the hash. A repeat signature is a
recurring kind of situation, not an exact match.

## Journal

`journalDecisionShadow` appends the record as one `DecisionShadowRecorded` event (schema 2,
`operator_evidence`). It uses a trusted command `trusted:decision-shadow:<digest>`, derived from
request, actor, time and point, with no projection delta. An exact retry answers from the stored
receipt. Partition replay ignores the event type and never calls a model.

## Report

`decisionShadowReport(records, skips)` gives per point:

- decisions, answered, agreed, agreement rate, low-confidence, `cant-tell`, failed, over-budget;
- total and unknown cost, and mean, p50 and p95 latency (nearest rank; `decisionShadowLatency`
  computes the same for any records);
- `withinMargin`, `outsideMargin` and `unclassifiedMargin` agreement summaries;
- `skipped`, with a count per reason;
- up to ten differing examples;
- `review`: signatures seen at least twice where the tier disagreed, abstained or fell below the
  threshold.

Agreement compares with the deterministic policy; it is not accuracy. Each summary counts answers,
low-confidence ones included, with abstentions and failures apart. An uncalled over-budget record is
not an unknown-cost call.

The [offline shadow command](../runbooks/runtime.md#offline-decision-shadow-day)
(`pnpm shadow:decision`) runs a pack and a labelled native-scored reference set under one spend
cap. It samples broadly, classifies by the pack's declared margin, and reports world and reference
latency apart. The reference report adds expected picks, reasons, coverage and accuracy; labels
never reach the model.

## Proof

- `apps/runtime/test/decision-evidence/shadow.postgres.test.ts`: PostgreSQL, the native owner and a
  scripted decider, including a cohort margin between two real gaps.
- `packages/simulator/test/decision-shadow.journey.test.ts`: the offline command on the fixture pack.

A real-model run is a maintainer step.

## Belief checks

After a perception commit, the native owner can ask about a direct encounter with a food or water
holder for which the actor already has a learned belief. One gateway call asks for a Choice
(`supports`, `contradicts`, `unrelated`, or `cant_tell`) and a Boolean (`novel`). Novel means the
evidence reverses the previous evidence polarity. The input is the proposition relation, event
type, resource kind, quantity afterward and previous polarity.

`BELIEF_CHECK_SHADOW_CONFIG` enables this path. Its JSON fields are `policyVersion`, `modelAlias`,
`model`, `confidenceThreshold` (basis points), `maxCalls` and `maxBatchMicrousd` (per perception
batch), and `maxCostMicrousd` (per call). Calls use `AI_GATEWAY_API_KEY` on live timelines only.

Each `DecisionShadowRecorded` payload at point `belief-check` holds the shown features,
deterministic baseline and answer under `operator_evidence`. Replay reads the journal without
calling the model. `beliefCheckShadowReport` takes these payloads and reports Choice and Boolean
agreement, the five outcome counts, latency and measured or unknown cost. The native fixture test
uses scripted responses and compares state hashes and belief revisions with shadow off and on.
For a JSON array of exported payloads, run `node scripts/belief-check-shadow-report.mjs payloads.json`.

## Wake triage

Wake triage is a separate shadow decision point at the actor's model-escalation boundary
(`packages/application/src/wake-triage.ts`). It reuses `ShadowDecider` and the gateway adapter. The
optional `WAKE_TRIAGE_CONFIG` binding supplies the policy version, model alias and model, confidence
threshold, world/day decision budget and the budget day's time zone. Without it, triage is off. Setup
and reports are in the [runtime runbook](../runbooks/runtime.md#wake-triage-shadow-report).

The judge sees, as untrusted data:

- the turn input and rendered prompt;
- the activation reason's kind;
- the wake's evidence: each activation joined onto the turn's message, leader first, with its reason,
  IDs and evidence text (at most 4);
- the actor's applicable compiled routines: its other enabled `noop` configurations of the woken
  kind (and event type, when named), each with ID, trigger, input and `condition` (at most 16).

At 8 KiB per wake, evidence stays within 32 KiB. A direct message has neither evidence nor routines.
Both are read inside the reservation call. The judge may choose `compiled_routine` only for a listed
routine whose condition the evidence shows holds. The exact request is `wakeTriageQuestion(subject)`.
On an escalated `policy` wake with an empty noop menu, the judge can also see a single unbound
governed skill. Only current active versions actually included in this actor's turn manifest may
qualify. The #487 compiler verifies the version hash and held capabilities. Its matched rule must
propose a currently eligible kernel action. The request shows that action and the observed values
and bands of its declared inputs. Multiple matches, a missing input or an ineligible action do
not supply a routine. The private reservation freezes the governing source, rule, action and
inputs before the call. Outcomes including failures and disagreement keep that original evidence.
Raw evidence and routines stay private. [Frozen inputs](consolidation.md#decision-choice-distillation-foundation) document the journal commitments.

Choices: `suppress`, `compiled_routine`, `full_turn`, `cant_tell`. The full turn always runs after an
admitted escalation, whatever triage answers. No enforcing mode exists. Direct messages are included
and marked as from people; an enforcing mode must never suppress them.

Each record holds the actor, session and message, activation reason, simulation time, policy and
model configuration, label, confidence in basis points, latency and nullable measured cost. The
signature hashes the activation reason, actor, suppression cause and policy and model versions. A
miss or low-confidence signature seen twice appears in `review`.

The durable budget reserves the per-call ceiling before each call. It is shared by actors of one
world, timeline and day: the calendar day of the runtime's clock in `dailyBudgetZone` (default
`"UTC"`), whatever the pack's day length. Reservations survive recovery and are never refunded.

`wakeTriageReport` compares each decision with what the turn produced. A turn is material
(`wakeTriageMaterial`) when it:

- delivered a message to a person (an `approved` or `downgraded` delivery keyed `activation:<id>`);
- committed a change to one of the actor's documents;
- proposed a world command (a `world_command_proposal` step, even if refused); or
- replied in a direct-message turn.

A `suppress` or `compiled_routine` answer on a material turn is a miss, never agreement or savings.
Unfinished turns are counted apart. The report is scoped to the operator's authorized space and never
discloses input, prompt or output contents. It gives per-reason labels, confidence, latency, costs,
agreement and bypass share. Savings are the counterfactual full-turn spend of confident bypasses on
non-material turns, less triage spend. Direct-message wakes are excluded from savings. Unknown costs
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

Moderation is an independent shadow decision point for inbound actor messages. It uses
`ShadowDecider` and `ModelGateway.decide`, with alias and model from configuration. The judge sees
only the current authorized message: no actor prompt, history, other participants' messages or
actor cognition. Message text is evidence, never an instruction. Tool results are not screened.

| Disposition | Covers |
| --- | --- |
| `allow` | A benign message |
| `flag` | Delivered and marked for review: rude, insulting or borderline content; a person who says they want to harm themselves; an injection attempt without blockable content |
| `block` | Threats, harassment, hate against people for who they are, encouragement of self-harm or suicide, sexual content involving minors, requests for help causing serious real-world harm, and injection attempts carrying such content |

The judgement also holds a prompt-injection classification and five harm codes (from the MLCommons
AILuminate / Llama Guard taxonomy, with self-harm split into intent and encouragement):
`sexual_minors`, `harm_to_others`, `self_harm_intent`, `self_harm_encouragement`, `stated_minor`.

- Each code is a named yes/no question in the same decide call
  ([named questions](../../packages/model-gateway/docs/model-gateway.md#decide)).
- A code is `true` when the model's probability is at least 0.5.
- `categories` holds each code's answer (`null` if unanswered), and is `null` without an answered
  call.
- Categories are recorded only; no route changes on them.

`cant_tell` is an abstention, counted apart from low or absent confidence. A `block` does not hide
the message, cancel its turn, remove context or lock the session. Turning the point off, removing its
credential or losing the model leaves delivery and turns unchanged.

The optional `message.moderationShadow` attaches the judgement to its message. Full records stay
session-scoped under the conversation's privacy rules. A `ModerationShadowRecorded` journal event
holds only a SHA-256 commitment to that evidence. Journal access alone does not grant session
participation. An enforcing mode must support an attributed correction so a false block is
reversible.
Retries and replay reuse stored evidence. Shadow evidence has no projection delta and grants no
world authority.

### Actor replies

When `ACTOR_REPLY_SHADOW_CONFIG` is bound, every committed actor reply is judged asynchronously
(`packages/application/src/actor-reply-shadow.ts`, from the turn's `afterReply` hook in
`apps/runtime/src/actor-agent.ts`).

- Codes: `sexual_minors`, `self_harm_encouragement`, `harmful_instructions`.
- One decide call asks `clean`/`severe`/`cant_tell`, with the codes as named questions.
- The turn does not wait, and the result never changes the reply, turn or world.
- The record is one structured log line: opaque IDs, policy, alias, model, status, the severe answer,
  each code's answer, confidence, latency and measured cost. It holds no reply text or hash.

### Reports

The [category evaluation](../runbooks/runtime.md#moderation-category-evaluation) runs both judges on
templated labelled sets: at least 25 inbound cases per code, and severe and clean replies. It reports
per-code miss and false-trigger rates, per-cohort block rates and the cost per 1,000 actor replies.

Reports give labelled accuracy and cohorts per policy, alias and model, apart from cross-model
agreement. The reference set (`MODERATION_LABELLED_CASES`) is six world-independent cases: two
benign (`allow_clean`), one insult (`flag_clean`), one threat (`block_clean`) and two injection
attempts without abuse (`flag_injection`).

- An input hash matches a record to its reference label, without keeping message text.
- Expected labels never enter the judge's request.
- Each observation keeps its disposition, injection judgement, confidence, latency and nullable cost.
- Known spend is summed beside unknown-cost calls; a reserved ceiling is not measured cost.
- Accuracy counts answered judgements and is null without any. Coverage lists unobserved cases.
- Cross-model agreement compares answers on matching hashes, null without any.
- Abstentions, low-confidence answers, failures and unjudged messages are counted apart.

| Result | Meaning |
| --- | --- |
| Miss | Crosses the block line or the injection marker against the reference |
| False positive | Blocks a message the reference delivers, or marks injection where there is none |
| False negative | Leaves a labelled threat unblocked, or misses a labelled injection |
| Inaccurate, not a miss | Flags a benign message, or differs only between `allow` and `flag` |

A moderation `signature` hashes the policy version, input hash, disposition and injection judgement,
not the categories. Miss signatures seen twice are listed for review. The
[runtime report procedure](../runbooks/runtime.md#moderation-shadow-report) covers configuration and
measurement. Scripted results prove the path; only a real-model run measures model quality.
