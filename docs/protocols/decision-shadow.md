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

- **Sampling.** The kernel requests planning under the pack’s `ambiguity` rule. An operator’s
  `samplingMargin` overrides that rule and samples top-two gaps within the raw margin. If neither
  requests planning, the kernel tries the optional `novelty` rule.
- **Classification.** Gaps within `cohortMargin` qualify. This can be a raw bigint or
  `{maxMarginBp}` relative to the best score. Fallback order is `samplingMargin`, the ambiguity
  score-margin bound, then unclassified. `utilityMargin.maxMargin` records the effective bound.

## Run

`runDecisionShadow({subjects, declarations, decider})` reads committed `{commandId, trace}`
decisions and returns `DecisionShadowRecord`s without writing the world.

1. Utility decisions need two eligible candidates and a planning request derived from the trace
   via `planningRequestFor` or the raw `samplingMargin`.
2. Use the first matching actor or archetype point. `score-margin` requires a top-two `margin`
   within `maxMargin`. `declared-ambiguity` accepts any request.
3. Exceeding per-run `maxCalls` or `maxMicrousd` records `over-budget` with detail `calls` or
   `spend` and skips the call. Unknown cost charges `reservedMicrousd` if set, otherwise the
   remaining spend budget.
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
   | `over-budget` (`shared-budget`) | Decider returned `budget_exceeded` before calling the provider, consuming no point budget |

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
batch), and `maxCostMicrousd` (per call). Calls use `VERCEL_AI_GATEWAY_API_KEY` on live timelines only.

Each `DecisionShadowRecorded` payload at point `belief-check` holds the shown features,
deterministic baseline and answer under `operator_evidence`. Replay never calls the model.
`beliefCheckShadowReport` reports Choice and Boolean agreement, the five outcome counts, latency and
measured or unknown cost; `node scripts/belief-check-shadow-report.mjs payloads.json` runs it on
exported payloads. The scripted native fixture test compares state hashes and belief revisions with
shadow off and on.

## Wake triage

Wake triage is a separate shadow decision point at the actor's model-escalation boundary
(`packages/application/src/wake-triage.ts`). It reuses `ShadowDecider` and the gateway adapter. The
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

At 8 KiB per wake, evidence stays within 32 KiB. A direct message has neither evidence nor routines.
Both are read inside the reservation call. The judge may choose `compiled_routine` only for a listed
routine whose condition the evidence shows holds. The exact request is `wakeTriageQuestion(subject)`.
On an escalated `policy` wake with an empty noop menu, the judge may also see one unbound governed
skill: a current active version in this actor's turn manifest, verified by the #487 compiler
(version hash, held capabilities), whose matched rule proposes a currently eligible kernel action.
The request shows that action and its declared inputs' observed values and bands. Multiple matches,
a missing input or an ineligible action supply no routine. The private reservation freezes the
governing source, rule, action and inputs before the call; every outcome keeps that evidence.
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
non-material turns, less triage spend. Savings exclude direct-message wakes. Unknown costs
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

| Disposition | Covers |
| --- | --- |
| `allow` | A benign message |
| `flag` | Delivered and marked for review: rude, insulting or borderline content; a stated wish to self-harm; an injection attempt without blockable content |
| `block` | Threats, harassment, hate against people for who they are, encouragement of self-harm or suicide, sexual content involving minors, requests for help causing serious real-world harm, and injection attempts carrying such content |

The judgement also classifies prompt injection and answers five harm codes (MLCommons AILuminate /
Llama Guard, self-harm split into intent and encouragement):
`sexual_minors`, `harm_to_others`, `self_harm_intent`, `self_harm_encouragement`, `stated_minor`.
Each is a named yes/no question in the same decide call
([named questions](../../packages/model-gateway/docs/model-gateway.md#decide)), `true` at a model
probability of at least 0.5. `categories` holds each answer (`null` if unanswered; wholly `null`
without an answered call); they change no route.

`cant_tell` is an abstention, counted apart from low or absent confidence. A `block` hides nothing,
cancels no turn, removes no context and locks no session. Turning the point off, removing its
credential or losing the model changes nothing.

`message.moderationShadow` may attach the judgement; full records stay session-scoped under the
conversation's privacy rules. The `ModerationShadowRecorded` journal event holds only a SHA-256
commitment and grants no session participation. Retries and replay reuse stored evidence, which has
no projection delta and grants no world authority. An enforcing mode must let an attributed correction reverse a false block.

### Actor replies

When `ACTOR_REPLY_SHADOW_CONFIG` is bound, the turn's `afterReply` hook
(`apps/runtime/src/actor-agent.ts`) judges every committed reply asynchronously
(`packages/application/src/actor-reply-shadow.ts`).

- Codes: `sexual_minors`, `self_harm_encouragement`, `harmful_instructions`.
- One decide call asks `clean`/`severe`/`cant_tell`, with the codes as named questions.
- The result never delays or changes the reply, turn or world.
- The record is one structured log line and one [telemetry](#telemetry) event, without reply text
  or hash.

### Telemetry

Every judgement is also exported as contentless telemetry, never a gate (`TelemetrySink`,
`packages/application/src/moderation-telemetry.ts`). Each closed `moderation.judgement` event
becomes one OTLP log record, one `moderation_judgements` counter point and one span.

- Fields: `source` (`inbound`/`reply`), opaque tenant, world, actor, session and engine judgement IDs, policy, alias, model, status, disposition or severe answer, injection, categories,
  confidence, latency, cost and `principal.pseudonym`. Never text, input hash, signature, commitment,
  client message ID or principal ID.
- The pseudonym is 32 hex characters of HMAC-SHA-256 under `TELEMETRY_PSEUDONYM_KEY` of the JSON
  array `["clockgrove.principal-pseudonym@1", tenantId, worldId, principalId]`, absent without the key.
- The span `chat <model>` carries `gen_ai.operation.name` (`chat`), `gen_ai.provider.name` (gateway
  route), `gen_ai.request.model`, `gen_ai.agent.id` (actor), `gen_ai.conversation.id` (session),
  usage when known, `clockgrove.moderation.*`.
- Failed or redirected exports drop. Without `TELEMETRY_OTLP_ENDPOINT` nothing is exported
  ([setup](../runbooks/runtime.md#moderation-telemetry)).

### Cases

Cases ask for human review and never gate (`moderation_cases`). With `MODERATION_CASE_CONFIG` bound,
a new `picked` inbound judgement at its `confidenceBp` or above answering `sexual_minors`,
`harm_to_others` or `self_harm_intent` opens `child_sexual_exploitation`, `real_world_threat` or
`self_harm_intent`; `probingCount` such injections by a principal in a world within
`probingWindowSeconds` open `injection_probing`. Nothing else opens or probes: blocks or flags alone
(abuse at actors, adult fiction, insults), other codes, unpicked judgements. One case per world,
principal and kind stays open; only `operator_evidence` reads them. The report's `caseCalibration`
is null without a picked labelled judgement or with a full-confidence labelled miss; otherwise it
clears the policy threshold and every labelled miss, with two probes a day.

A provider refusal of a turn's actor call or inbound judgement opens `provider_block` without any
config and is never routed around. Vendors see only a per-principal safety identifier: an HMAC of
tenant and principal under `RUNTIME_SIGNING_SECRET`.

### Reports

The [category evaluation](../runbooks/runtime.md#moderation-category-evaluation) runs both judges on
templated labelled sets: at least 25 inbound cases per code, and severe and clean replies. It reports
per-code miss and false-trigger rates, per-cohort block rates and cost per 1,000 actor replies.

The reference set (`MODERATION_LABELLED_CASES`) is six world-independent cases: two
benign (`allow_clean`), one insult (`flag_clean`), one threat (`block_clean`) and two injection
attempts without abuse (`flag_injection`).

- An input hash, not text, matches a record to its label; labels never enter the request.
- Each observation keeps the judgement, latency and nullable cost. Known spend is summed beside
  unknown-cost calls; a reserved ceiling is not measured cost.
- Accuracy counts answered judgements; cross-model agreement compares answers on matching hashes;
  each is null without any. Coverage lists unobserved cases.
- Abstentions, low-confidence answers, failures and unjudged messages are counted apart.

| Result | Meaning |
| --- | --- |
| Miss | Crosses the block line or the injection marker against the reference |
| False positive | Blocks a message the reference delivers, or marks injection where there is none |
| False negative | Leaves a labelled threat unblocked, or misses a labelled injection |
| Inaccurate, not a miss | Flags a benign message, or differs only between `allow` and `flag` |

A moderation `signature` hashes policy version, input hash, disposition and injection judgement, not
categories. Miss signatures seen twice are listed for review
([procedure](../runbooks/runtime.md#moderation-shadow-report)). Scripted results prove the path;
only real models measure quality.
