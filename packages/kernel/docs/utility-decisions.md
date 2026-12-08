# Utility decisions and movement choice

## Policy

`policy.utility` is optional and requires `wellbeing` (see the
[domain contract](../../domain/docs/utility.md)).

| Field | Value |
| --- | --- |
| `schemaVersion`, `scorer`, `scorerVersion` | `1`, `"clockgrove.routine-utility"`, `1` |
| `thirstWeight`, `expectationWeight`, `travelWeight` | basis points, 0 to 10000 |
| `unitsPerSecond` | positive fixed-point bigint |
| `perceptionRange` | non-negative fixed-point bigint |
| `biteQuantity` | positive safe integer |
| `hungerReliefPerUnit`, `thirstReliefPerUnit` | 1 to 10000 |
| `ambiguity` | optional; see [Planning requests](#planning-requests) |
| `decisionPoints` | optional; the kernel never reads them ([domain contract](../../domain/docs/utility.md#decision-points)) |

## Cognition inputs

**Scripted.** `state.scriptedCognition` (optional, requires `utility`) is `{schemaVersion: 1,
source: "scripted", entries}`, at most 64 entries sorted by unique `ref` (prefix `scripted:`). An
entry has `kind` (`belief` or `memory`), `actorId` (a needs actor), `targetObjectId` (an active food
or water holder or shelter), `value` (0 to 10000) and `effectiveAt`.

**Learned.** `WorldKernelInput.learnedCognition` (optional) is `{schemaVersion: 1, source:
"learned", entries}`. It holds the actor's `active` and `weakened` beliefs (refs
`learned:belief:<id>@<revision>`) and `direct` episodes (`learned:episode:<id>`, kind `memory`),
settled by the caller before the call. It is never state and never hashed. Entries are sorted by
unique `ref` (prefix `learned:`), have the scripted fields except `attributedTo`, and number at most
64 per actor. [Belief update](beliefs.md) builds it.

**Effective entries.** An entry is effective for its `actorId` when `effectiveAt` is at or before
the decision time. A decision reads at most 64 effective entries, scripted plus learned, keeping the
highest `value`, then the lower `ref`.

**Attributed evidence.** A scripted `belief` may carry `attributedTo`: another needs actor the
evidence came from. It is refused on a `memory`, on the entry's own actor and on a non-id. Such an
entry counts only if the attributing actor had not died before `effectiveAt` (`effectiveAt ==
death.diedAt` still counts). An entry effective before the death keeps counting. Without lifecycle
state nobody dies.

## Candidates, features and score

Under a `utility` policy every due decision uses the registry (`stay@1`, `seek-food@1`,
`seek-water@1`, `seek-shelter@1`, scorer `clockgrove.routine-utility@1`) instead of
`chooseRoutine`. Candidates are `stay`, then one seek per active food holder, water holder and
shelter, in object-id order. No random stream is drawn.

Features (bigints):

| Feature | Value |
| --- | --- |
| `hunger`, `thirst`, `wetness`, `rain`, `health` | the actor's current values |
| `uncomfortable` | 10000 or 0 |
| `U` | 10000 when comfortable, else `20000 - health` |
| `travelMs` (seek) | planned travel time |
| `perceived` (seek) | 10000 when within `perceptionRange`, else 0 |
| `remembered` (seek) | 10000 when an effective entry for the target is a `memory`, else 0 |
| `expectation` (seek) | sum of effective entry values for actor and target, capped at 10000 |
| `freshness` (food), `protection` (shelter) | holder freshness, or the belief policy's `assumedFreshness` for an [unseen](#unseen-food) believed or disbelieved holder; shelter rain protection |

`UTILITY_FEATURE_SCALES` gives each feature's unit, `level` (`actor` or `candidate`; required) and
meaning, for readers outside the kernel. `utilityFeatureBand(name, value)` gives the quarter (`0` to
`3`) of a basis-point range, or `yes`/`no` for a flag; milliseconds are not banded.

Score (floor division): `stay` is 0. A seek scores
`need*U/10000 + expectation*expectationWeight - travelMs*travelWeight*10000/decisionIntervalMs`,
where `need` is:

- food: `hunger*hungerWeight*freshness/10000`;
- water: `thirst*thirstWeight`;
- shelter: `(wetness+rain)*protection*shelterWeight/10000`.

`hungerWeight` and `shelterWeight` are fields of the base behaviour policy.

A candidate is excluded for the first that applies: `outside-current-space-or-frame`,
`not-perceived` (out of range and no effective entry), `believed-unavailable` (unseen food whose
belief is contradicted, with no effective belief), `unavailable` (quantity 0), `no-rain-protection`,
`unreachable` (no plan). The shelter reflex limits the pool to eligible
shelters when wetness is at least `environment.shelterReflexThreshold` (9000 when undeclared); the
rule-based chooser uses the same threshold. Ties go by `actionKey`. `seek-water` requires a target;
`seek-food` may carry one.

### Unseen food

Judgement is on when `learnedCognition` carries `assumedFreshness` and `contradicted` (the world's
belief policy learns). It applies only to a `seek-food` target in the actor's space and frame that
is not perceived; `unseenFoodJudgement` is the test.

- **Believed**: an effective entry of kind `belief` (scripted or learned) names the target.
  `freshness` is `assumedFreshness` and `need` uses it. `unavailable` is not applied: the actor
  cannot know the quantity. The other exclusions apply and refs are recorded as usual.
- **Disbelieved**: no effective belief, but a `contradicted` entry for actor and target is effective.
  `freshness` is `assumedFreshness` and the candidate is excluded as `believed-unavailable` (still
  `not-perceived` when it has no effective entry at all). The contradicted refs join `beliefRefs`.
- **Neither**, a perceived target, water, shelter, or judgement off: the rules above, unchanged.

**Trace.** `DecisionTrace` fields:

- `policyVersion` is `<policy.version>/clockgrove.routine-utility@1`;
- every candidate carries its features, score and exclusion;
- `perceptionRefs` are `perceived:<objectId>@<time>`;
- `beliefRefs` and `memoryRefs` are the sorted effective refs;
- `randomDraws` is empty;
- `outcomeLinks` are `plan:<objectId>@<time>`, plus the movement id when a plan starts, replans or
  completes at once.

## Planning requests

Choice order is reflex, utility scoring, then a planning request only for declared ambiguity or
novelty. Under `policy.utility.ambiguity` (see the
[domain contract](../../domain/docs/utility.md#ambiguity-declaration)), every dispatched
`utility`-tier decision is checked after its trace is final; a `reflex` decision never is. Declared
conditions are tried in kind order and the first that holds is recorded.

Declaration version 2, the only one admitted:

- `score-margin`: at least two eligible candidates, and best minus second best (selection order) is
  at most `best * maxMarginBp / 10000` (bigint division). `maxMarginBp: 0` holds on exact ties.
- `unperceived-target`: the selected seek's target has `perceived`, `remembered` and `expectation`
  all 0. A remembered or believed target out of view is not novel.

The decision then pushes a second draft, kind `planning-request`, right after its `routine` draft:

`{schemaVersion: 1, requestId, status: "recorded", objectId, simulationTime, commandId,
policyVersion, ambiguityVersion, condition, candidates, fallbackAction}`

- `commandId` is the dispatched `world.decision` command; `requestId` is `planning_<fnv1a64>` of
  `["clockgrove-planning-request-v1", commandId]`.
- `ambiguityVersion` is the declaration's `schemaVersion` (2).
- `condition` is `{kind: "score-margin", maxMarginBp, margin}` or `{kind: "unperceived-target",
  targetObjectId}`; `margin` is the raw top-two gap.
- `candidates` are the trace's eligible candidates in order, with features and scores;
  `fallbackAction` is the trace's `selectedAction`.

The request is data only. The call has already selected, journaled and planned the fallback. It
draws no random number and changes no event, schedule or state, so live steps and fast-forward
record identical requests. The kernel never executes it. Without the declaration no request is
made. `WorldKernelResult.decisionDrafts` keeps its `DecisionDraft<DecisionTrace>` type; readers
select by `kind`.

## Plans and arrival

- An actor already at the target, or seeking a shelter whose cover already covers it
  (`shelterMatches`), arrives at once; `travelMs` is 0.
- Otherwise the decision emits the set-out `location.changed` when needed (the Leaving rule in
  [spatial movement](spatial-movement.md#world-time-a-move-passes)), then `movement.started` via
  `planMovement` (anchor at the target, else the target pose; `movementIdFor` of the dispatch
  command id).
- The same action continues silently; a different seek replans (`movement.replanned`); `stay`
  interrupts (`movement.interrupted`).
- `world.advance` registers one movement system per moving actor. It emits region crossings,
  `movement.completed` and cover-crossing `location.changed` at exact times, using
  `expectedCrossings`, `movementCompletionTime` and `coverIntervals`.
- `utility.plan-matches-action@1` is a precondition and post-state invariant of every command.
- A decision that stops a walk applies the stopping rule. A walk stopped at the new target's
  coordinates arrives as a completed move does.

Arrival effects, in order:

1. Location: the move ends in the active shelter covering the target (the sought one first), else
   open ground. An immediate arrival of an actor not walking enters only a sought shelter. Emits
   `location.changed` unless already there.
2. Food or water: `q = min(biteQuantity, holder quantity)`. Emits `resource.consumed {objectId:
   holder, kind, quantity, consumerId: actor}`, then `needs.relieved` with `value = max(0, current -
   q*reliefPerUnit)`. Neither when `q` is 0.

Arrival events name the decision's plan (`plan:<objectId>@<time>`). When `world.advance` completes a
movement no decision started, they name the movement id. A decision's movement id is
`movementIdFor` of the actor's decision dispatched at the movement's start. Actors are integrated
before a location change; relieved needs re-arm threshold crossings.

**Events** (version 1, one reducer each):

| Event | Payload | Effect |
| --- | --- | --- |
| `location.changed` | `{objectId, locationId \| null, planId}` | Sets any object's location |
| `needs.relieved` | `{objectId, need, sourceObjectId, quantity, value, planId}` | Sets the need |

`resource.event-authority.<world command>@1` allows the movement events, `resource.consumed` and
both events above.

## Material decisions

Every due decision is scored, traced and rescheduled. It journals events only when material: it
selects an action other than the actor's `selectedAction` (or the first one), or its plan emits an
event. A repeat with an event-free plan emits nothing: no `needs.changed`, `wellbeing.integrated`,
`growth.integrated` or `routine.selected`.

- Integration is split-independent, so material events and final state do not change; only
  `revision` and incidental integration events differ.
- The trace equals the journaled case except `inputRevision`.
- An unchanged scheduled `world.decision` is an idempotent no-op: zero events, one schedule upsert.
- It does not advance `simulationTime`. A projection integrates forward from its own
  `integratedAt`.

**`routine.selected@2`.** Emitted once per material decision, payload `{objectId, action}`; the
reducer sets `selectedAction`. Version 2 is its one version: replay and rule evaluation read events
as journaled and refuse or skip any other version.

## Same-time order

Health crossings, then routine region crossings, then arrivals in object-id order
(`movement.completed`, `location.changed`, `resource.consumed`, `needs.relieved`,
`comfort.changed`), then decisions. A decision emits `routine.selected`, then its plan:

- a new seek: set-out `location.changed`, then `movement.started`;
- a `stay` that stops a walk: `movement.interrupted`, then the stopping `location.changed`;
- a walk stopped at its new target: `movement.interrupted`, then the arrival.

An arrival does not bring its own actor's decision forward.

## Re-deciding when a selection becomes impossible

An actor's queued decision moves forward to the instant its selected seek stops being possible
(`impossibleSelections`, using the scorer's target test): the target is retired, is no longer that
resource kind, or holds none of it.

- A holder with none stops an actor still walking to it, and one that arrived in the same instant
  and consumed nothing. An actor that ate there, or is settled there, keeps its action.
- An empty food holder the walker cannot see but believes in ([Unseen food](#unseen-food)) does not
  stop its walk: it cannot know the holder is empty. A retired or changed holder still does.
- The check runs after each time group with an arrival, spoilage or water change, after a process
  fires, after a decision, and in `object.retire`, `resource.consume` and `resource.transfer`.
- A decision already due, or the mover's own during a move, is not moved.
- `portal.close` needs no hook: it is refused while a movement must still cross the portal.
- The decision that just ran is never brought back to its own instant.
- `chooseRoutine` (no `utility`) offers only active shelters, as the scorer does.

## `maxEvents`

The minimum is `perActor*actors + plants + water holders + 1`, with `perActor` 2 (utility requires
wellbeing). Smaller is `invalid-input` at `payload.maxEvents`. Groups are indivisible and sized
exactly before emission:

- **Decision group** for due actor `a` at `t`: 0 when unchanged, else
  `integrationEvents(a, t) + pendingPlants(t) + 1 + planEvents`.
  - `integrationEvents(a, t)`: 0 to `perActor` (`needs.changed` if needs change, plus
    `wellbeing.integrated` if not yet integrated at `t`).
  - `pendingPlants(t)`: active plants not yet integrated at `t`.
  - The 1 is `routine.selected`.
  - `planEvents`: set-out location (0 or 1) + movement event (0 or 1) + stopping location (0 or 1)
    + immediate-arrival events.
- **Arrival or crossing group** at `t`: the wellbeing group size + routine crossings + for each
  arriving actor `b`, (`integrationEvents(b, t)` if not yet integrated in the group) + 1
  (`movement.completed`) + `arrivalEvents(b)`; plus, for each actor `c` crossing a cover without
  completing, (`integrationEvents(c, t)` if needed) + 1.
  - `arrivalEvents(b)`: `location.changed` (0 if already there), plus for food or water
    `resource.consumed` + `needs.relieved` + any `comfort.changed` (both 0 when `q` is 0).
- **Final group**: the minimum above.

A group that cannot fit an empty command is `invalid-input` at `payload.maxEvents`. Otherwise the
call stops before it with a continuation.

## Refusals

Frozen, returned, never thrown.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `pack.pack.policy.utility` or below (wrong type, missing or extra field, unknown `schemaVersion`, `scorer` or `scorerVersion`, no `wellbeing`, weight outside 0 to 10000, non-positive `unitsPerSecond` or `biteQuantity`, negative `perceptionRange`, relief outside 1 to 10000) | - |
| `invalid-input` | `pack.pack.policy.utility.ambiguity` or below (not an object; missing or extra field; a `schemaVersion` other than 2; `conditions` empty, too long or sparse; at `conditions[i].kind` an unknown, out-of-order or repeated kind; `conditions[i].maxMarginBp` not an integer 0 to 10000; an extra condition field at its name) | - |
| `invalid-input` | `partition.state.scriptedCognition` or below (wrong shape, unknown `schemaVersion`, `source` not `scripted`, more than 64 entries, bad or unordered `ref`, unsupported `kind`, value outside 0 to 10000, negative `effectiveAt`, no `utility` policy, `actorId` unknown, without needs or retired, `targetObjectId` not an active holder or shelter). A dead actor's entry is kept, not refused. | - |
| `invalid-input` | `learnedCognition` (wrong shape, unknown `schemaVersion`, `source` not `learned`, `ref` without `learned:`, longer than 512, unordered or duplicated, unsupported `kind`, value outside 0 to 10000, `effectiveAt` not a non-negative signed 64-bit value, more than 64 entries for one actor) | - |
| `invalid-input` | `payload.maxEvents` | - |
| `precondition-failed` | `state.entities[i].movement` (active movement disagrees with the selected action) | `utility.plan-matches-action@1` |
| `invariant-violated` | `state.entities[i].movement` | `utility.plan-matches-action@1` |
| `check-error` | `request.systems[i]` (a movement system throws) | `catch-up.system@1` |
| `handler-failed` | `handler` (a candidate or the scorer throws) | - |
| `reducer-failed` | `events[i]` | - |

The `decisions` section of the [evidence reports](evidence.md#evidence-report-files) checks every
exclusion against world facts and every relief by exact arithmetic. Death from health is in
[lifecycle](lifecycle.md).

## Pure counterfactual scoring

`replayUtilityCounterfactual(captured, recorded, interventions)` reuses `scoreUtility` against
caller-captured inputs. It is a library operation only; it exposes no runtime read or persistence
path. `CapturedUtilityDecision` contains the complete pinned physical behavior manifest (including
policy and content hash), the exact integrated physical state passed to scoring, settled learned
cognition when present, actor and command identity, simulation clock, named random state and
explicit evaluator identity/version. Scripted cognition remains in the physical state. Callers must
capture this envelope at the scoring boundary; a later state or fresh cognition read cannot
substitute for it. An omitted learned input explicitly means none was read.

The supported evaluator is `clockgrove.routine-utility@1`. Replay first validates its inputs and
reproduces every scoring trace field exactly: candidates, features, scores, exclusions, selection,
input revision, simulation time, policy version, tier, cognition/perception refs and random draws.
Only `outcomeLinks` are excluded: the world handler appends those after scoring when planning and
executing movement or arrival. Returned traces omit that field too. This evaluator draws no random
numbers, but the capture must still carry valid named random state; no stream advances. A
`baseline_mismatch` returns no actual or hypothetical evidence, even if the requested intervention
is invalid. The function does not verify a manifest content hash against external pack storage;
the capturing caller owns that binding and source authorization.

After successful baseline reproduction, `interventions` must be a one-element array of exactly
`{kind: "need", need: "hunger" | "thirst", value}`. `value` is an integer in 0..10000. Replay
replaces only that actor's hunger or thirst in an immutable copy and scores again, including
comfort derivation from the changed need. It returns `actual` and `hypothetical` labelled scoring
traces and a scope statement. `selection: "unchanged"` means the selected action stayed the same;
changed candidate features and scores are still shown. The same value is a valid intervention.

Missing captures, records or actors return `unavailable/missing-input`; incompatible or malformed
captured inputs return `unavailable/incompatible-input`. Unsupported evaluator identities/versions
(including model turns and compiled-policy selections), unsupported or invalid interventions, and
multiple interventions return typed `unsupported` reasons. No failure includes comparison traces.

Design checklist and handoff:

1. Authority: this pure scorer has no command, canonical mutation, cognition write, provider or I/O
   capability. Callers own authorization before supplying private captures.
2. Growth: no stored records, loops over history, jobs or retries are introduced. Evaluation costs
   two existing bounded scorer calls, only on an explicit comparison request.
3. Identity: the recorded actor and command identities are supplied in the captured envelope;
   candidate and cognition identity keep existing domain types.
4. Hot path: existing decisions do no extra work. The replay utility is opt-in and independent.
5. Independent proof: `utility-counterfactual.journey.test.ts` pins literal full scoring traces,
   one changed selection, unchanged selections, refusals and unchanged captured input bytes.
6. Sourced bounds: the one-intervention limit is Objective #538's decision. Need bounds 0..10000
   follow the domain need contract. Evaluator and candidate versions remain the utility registry's.
