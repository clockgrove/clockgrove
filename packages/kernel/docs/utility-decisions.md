# Utility decisions and movement choice

## Policy

Optional `policy.utility` requires `wellbeing` ([domain contract](../../domain/docs/utility.md)).

| Field | Value |
| --- | --- |
| `schemaVersion`, `scorer`, `scorerVersion` | `1`, `"clockgrove.routine-utility"`, `1` |
| `thirstWeight`, `expectationWeight`, `travelWeight` | 0–10000 basis points |
| `scaleExpectationByNeed` | optional boolean, default false |
| `unitsPerSecond` | positive fixed-point bigint |
| `perceptionRange` | non-negative fixed-point bigint |
| `biteQuantity` | positive safe integer |
| `hungerReliefPerUnit`, `thirstReliefPerUnit` | 1–10000 |
| `wants` | optional; see [wants](belief-acts.md#the-wants) |
| `ambiguity` | optional; see [Planning requests](#planning-requests) |
| `work` | optional; see [Work](#work) |
| `decisionPoints` | optional live-selection scope and trigger ([domain contract](../../domain/docs/utility.md#decision-points)) |

[word-budget]: # (110)

## Cognition inputs

**Scripted.** Optional `state.scriptedCognition` requires `utility`: `{schemaVersion: 1,
source: "scripted", entries}`, at most 64 entries sorted by unique `ref` (prefix `scripted:`).
Fields: `kind` (`belief`/`memory`), `actorId` (needs actor), `targetObjectId` (active food/water
holder or shelter), `value` (0..10000), `effectiveAt`.

**Learned.** Optional `WorldKernelInput.learnedCognition` is `{schemaVersion: 1, source:
"learned", entries}`: actor `active` and `weakened` beliefs (refs
`learned:belief:<id>@<revision>`) and `direct` episodes (`learned:episode:<id>`, kind `memory`),
settled before calling. Neither state nor hashed, its entries use scripted fields except
`attributedTo`, sorted by unique `ref` (prefix `learned:`), at most
64 per actor. [Belief update](beliefs.md) builds it.

**Effective entries.** For each actor at `decisionTime`, keep the highest 64 effective
(`effectiveAt <= decisionTime`) scripted/learned entries by `value`, then lower `ref`.

**Attribution.** Only scripted beliefs may name another needs actor as `attributedTo`;
self-attribution/non-ids refuse. Evidence counts unless that actor died before `effectiveAt`
(equality counts); without lifecycle nobody dies.

[word-budget]: # (138)

## Candidates, features and score

`utility` replaces `chooseRoutine` with registry candidates (`stay@1`, `seek-food@1`,
`seek-water@1`, `seek-shelter@1`; scorer `clockgrove.routine-utility@1`): `stay`, then active
food, water and shelter targets in ObjectId order.
Optional [`resourceModalities`](../../world-pack-sdk/docs/source-and-compatibility.md) extend food
and water detection for this decision only. One local sense must provide full detail
under the audience policy, regardless of subscriptions.
With `repertoire`, comfortable actors draw weighted rest/groom/play/investigate/den trips;
discomfort/reflexes take priority. Dispatch draws choice then timing, normalizing by +2147483648.
Choice modulo eligible weights wins at `bestSeek+1`; deadline is duration plus timing modulo
`(timingJitterMs+1)` (needs: interval). Overflow: `precondition-failed` at `schedules[i].dueAt`.
Rest/groom/play stop walks.
Investigate/leave target reachable non-actor, non-shelter objects; leaving requires shelter.
Destinations rank Personality favourites minus aversions, then capped belief confidence.
Return ties use ObjectId; investigate/leave draws. Sight or effective cognition is required;
candidates record `perceived`, `remembered`, `expectation`, evidence refs.
Scoring caches destination plans; trial/material calls remain independent.
Routine arrivals never eat. Counterfactuals restore captured streams.

`utility.familySafety` uses canonical lifecycle stages/parent links for living dependents and
active living parents in the same space/frame. Positions at decision time trigger rendezvous
when a parent exceeds `maxParentDistance`, or rain reaches `rainIntensityAtLeast` while the child
lacks effective intrinsic/occupied-shelter protection. Rain protection needs no living parent;
occupancy follows needs integration.
Safety overrides needs/reflexes/discretionary routines with `return-den` to the shared refuge,
resting only at its exact anchor. Safety and discretionary returns complete only there while
suitable, even after separation clears; arrival occupies refuge. Other returns/`seek-shelter`
complete under target cover. The refuge must be active, stationary, protective, reachable and in
the same space/frame; otherwise retain the original selection.
Overrides preserve choice/timing draws and recheck after normal interval plus jitter.
No added state/schedules/actions.

[Confrontation returns](../../simulator/docs/in-page-host.md#confrontation-returns).

Features (bigints):

| Feature | Value |
| --- | --- |
| `hunger`, `thirst`, `wetness`, `rain`, `health` | the actor's current values |
| `uncomfortable` | 10000 or 0 |
| `U` | 10000 when comfortable, else `20000 - health` |
| `travelMs` (targeted action) | planned travel time |
| `perceived` (targeted action) | 10000 within `perceptionRange` or detected by a resource sense, else 0 |
| `remembered` (targeted action) | 10000 when an effective entry for the target is a `memory`, else 0 |
| `expectation` (targeted action) | sum of effective entry values for actor and target, capped at 10000 |
| `freshness` (food), `protection` (shelter) | holder freshness, or the belief policy's `assumedFreshness` for an [unseen](#unseen-food) believed or disbelieved holder; shelter rain protection |

`UTILITY_FEATURE_SCALES` declares units, required `actor`/`candidate` levels and meanings.
`utilityFeatureBand(name, value)` returns basis-point quarters (0–3) or `yes`/`no` flags;
milliseconds stay unbanded.

Score (floor division): `stay` is 0. A seek scores
`need*U/10000 + expectation*expectationWeight + personalityPreference - personalityAversion - travelMs*travelWeight*10000/decisionIntervalMs`,
where `need` is:

- food: `hunger*hungerWeight*freshness/10000`;
- water: `thirst*thirstWeight`;
- shelter: `(wetness+rain)*protection*shelterWeight/10000`.

With `scaleExpectationByNeed`, only the expectation term changes:
`floor(expectation*expectationWeight*needBps/10000)`. Raw `needBps` is `hunger` (food),
`thirst` (water) or `min(10000,wetness+rain)` (shelter). Recorded features stay unchanged.

Base policy supplies `hungerWeight` and `shelterWeight`.
Personality traces `preferences`/`aversions`: matching target IDs contribute 10000, otherwise 0.
Without Personality, omit both inputs; they contribute 0.

First applicable exclusion: `outside-current-space-or-frame`, [`anothers`](../../domain/docs/ownership.md),
`not-perceived` (undetected and no effective entry), `believed-unavailable` (unseen food whose
belief is contradicted, without effective belief), `unavailable` (quantity 0), `no-rain-protection`,
`unreachable` (no plan, or a walk for a kind the visitor policy lists as `anchored`). The shelter reflex limits the pool to eligible
shelters when wetness is at least `environment.shelterReflexThreshold` (9000 when undeclared); the
rule-based chooser uses the same threshold. Ties use `actionKey`. `seek-water` requires a target;
`seek-food` may carry one.

[word-budget]: # (559)

### Unseen food

Judgement requires `learnedCognition.assumedFreshness` and `contradicted` (the world's belief policy
learns). `unseenFoodJudgement` admits only unperceived `seek-food` targets sharing actor space/frame.

- **Believed.** An effective scripted/learned `belief` names the target. Use `assumedFreshness`
  for `freshness` and `need`. Unknown quantity prevents `unavailable`. Keep other exclusions and refs.
- **Disbelieved.** An effective actor-target `contradicted` entry without effective belief sets
  `freshness` to `assumedFreshness`. Exclude as `believed-unavailable` (`not-perceived` without
  any effective entry). Include contradicted refs in `beliefRefs`.
- Otherwise (including perceived targets, water, shelter or disabled judgement), apply ordinary rules.

**`DecisionTrace` fields**

- `policyVersion` = `<policy.version>/clockgrove.routine-utility@1`
- Per candidate, features, score and exclusion
- `perceptionRefs` = `perceived:<objectId>@<time>`
- `beliefRefs`, `memoryRefs` contain sorted effective refs
- `randomDraws` contains repertoire choice and timing draws or stays empty
- `outcomeLinks` contains `plan:<objectId>@<time>` plus movement ID on start, replan or immediate completion

[word-budget]: # (134)

## Work

`workOptions` lists what a declared resident ([domain contract](../../domain/docs/work.md)) could do
now, within its hours. Each is a candidate with features `taskNeed` and `travelMs`, scored
`taskNeed*weight - travelMs*travelWeight*10000/decisionIntervalMs`. The best positive one is chosen
when the actor is comfortable, or no seek scores above 0, and neither the shelter reflex nor family
safety applies, so it comes before the resident's [wants](belief-acts.md#the-wants). A resident considers seeks only when it is uncomfortable or as wet as the reflex
threshold, and then only targets it perceives or has evidence of.

- Out of `reach`, the decision walks there and the next is due on arrival. In reach, `performWork`
  runs the ordinary command inside the decision, under all its preconditions. The next is due after
  `turnMs`; with nothing to do, after `restMs` or at the next working day.
- The act's events follow its `routine.selected`. Their `effectiveActorId` is the resident and their
  `immediateCauseId` the `world.decision` command. The trace links `work:<command type>:<command id>`.
- `resource.event-authority` admits those events only after that selection in the same decision.
- Work makes no planning request. A decision group may also hold up to `MAX_WORK_EVENTS`.

[word-budget]: # (187)

## Planning requests

After fixed utility scoring, apply [`policy.utility.ambiguity` v2](../../domain/docs/utility.md#ambiguity-declaration)
in kind order. Reflexes (including family safety) bypass planning. First match wins.

- `score-margin` requires two eligible candidates with raw top-two gap
  `margin <= best * maxMarginBp / 10000` (bigint division, zero requires ties).
- `unperceived-target` requires a selected seek with zero `perceived`, `remembered` and `expectation`.

A match adds `planning-request` immediately after `routine` in `WorldKernelResult.decisionDrafts`
(`DecisionDraft<DecisionTrace>`, discriminate by `kind`).

`{schemaVersion: 1, requestId, status: "recorded", objectId, simulationTime, commandId,
policyVersion, ambiguityVersion: 2, condition, candidates, fallbackAction}`

- `requestId` is `planning_<fnv1a64>` of `["clockgrove-planning-request-v1", commandId]`
  using the dispatched `world.decision` ID.
- `condition` is `{kind: "score-margin", maxMarginBp, margin}` or `{kind: "unperceived-target", targetObjectId}`.
- `candidates` preserves eligible trace order, features and scores. `fallbackAction` stays fixed.

With at least two distinct eligible keys, the first point matching actor/archetype
scope and trigger reads `WorldKernelInput.utilityAnswers` in trial order.
Missing (off), null (unavailable), accessor or unlisted (invalid) answers and spent
limits (budget) use the fallback. Replay verifies menu and resolution.

Trial and execution share one captured answer, retaining original jitter.
`WorldKernelResult.utilityDecisions` includes unchanged routines and, for replay,
the final event-limited trial marked `deferred` (no dispatch). No kernel model calls.

[word-budget]: # (190)

## Plans and arrival

- At targets or under sought shelter cover (`shelterMatches`), arrive immediately with `travelMs: 0`,
  except family-refuge returns require the exact anchor as above.
- Otherwise the decision emits the set-out `location.changed` when needed (the Leaving rule in
  [spatial movement](spatial-movement.md#world-time-a-move-passes)), then `movement.started` via
  `planMovement` (anchor at the target, else the target pose; `movementIdFor` of the dispatch
  command id).
- Same actions continue silently; different seeks replan (`movement.replanned`); `stay`
  interrupts (`movement.interrupted`).
- `world.advance` registers one movement system per moving actor. It emits region crossings,
  `movement.completed` and cover-crossing `location.changed` at times, using
  `expectedCrossings`, `movementCompletionTime` and `coverIntervals`.
- `utility.plan-matches-action@1` is a precondition and post-state invariant of every command.
- Stopped walks use the stopping rule; stopping at the target counts as arrival.

Arrival effects, in order:

1. Location: the move ends in the active shelter covering the target (the sought one first), else
   open ground. An immediate arrival of an actor not walking enters only a sought shelter. Emits
   `location.changed` unless already there.
2. Food or water: `q = min(biteQuantity, holder quantity)`. Emits `resource.consumed {objectId:
   holder, kind, quantity, consumerId: actor}`, then `needs.relieved` with `value = max(0, current -
   q*reliefPerUnit)`. Neither when `q` is 0.

Arrival events name the decision plan (`plan:<objectId>@<time>`), or the movement id when
`world.advance` completes non-decision movement. Decision movement IDs use `movementIdFor` of the
actor's decision dispatched at movement start. Integrate actors before location changes;
relieved needs re-arm threshold crossings.

**Events** (version 1, one reducer each):

| Event | Payload | Effect |
| --- | --- | --- |
| `location.changed` | `{objectId, locationId \| null, planId}` | Sets any object's location |
| `needs.relieved` | `{objectId, need, sourceObjectId, quantity, value, planId}` | Sets the need |

`resource.event-authority.<world command>@1` allows the movement events, `resource.consumed` and
both events above.

[word-budget]: # (292)

## Material decisions

Score, trace and reschedule every decision. Splitting preserves material events and final state
except `revision`, incidental integrations and trace `inputRevision`.

- Action changes or plan events emit one `routine.selected@2` with `{objectId, action}` setting
  `selectedAction`. Replay/rules refuse or skip other versions.
- Unchanged `world.decision` upserts its schedule without selection events. With repertoire
  and lifecycle, pending water integrations and necessary `time.advanced` commit the observed
  [horizon](../../../docs/world-and-play.md#time) except during moves. Otherwise `simulationTime` holds and projections integrate
  from `integratedAt`.

[word-budget]: # (77)

## Same-time order

Health crossings, then routine region crossings, then arrivals in object-id order
(`movement.completed`, `location.changed`, `resource.consumed`, `needs.relieved`,
`comfort.changed`), then decisions. A decision emits `routine.selected`, then its plan:

- a new seek: set-out `location.changed`, then `movement.started`;
- a `stay` that stops a walk: `movement.interrupted`, then the stopping `location.changed`;
- a walk stopped at its new target: `movement.interrupted`, then the arrival.

Arrivals never advance their actor's decision.

[word-budget]: # (66)

## Re-deciding when a selection becomes impossible

`impossibleSelections` advances queued decisions when selected seeks become impossible, using the
scorer's target test: retired target, changed resource kind, or empty holder.

- Empty holders stop walkers and arrivals that consumed nothing; fed or settled actors keep their action.
- Unseen, believed food holders ([Unseen food](#unseen-food)) becoming empty do not stop walkers:
  quantity is unknown. Retired or changed holders still do.
- The check runs after each time group with an arrival, spoilage or water change, after a process
  fires, after a decision, and in `object.retire`, `resource.consume` and `resource.transfer`.
- A decision already due, or the mover's own during a move, is not moved.
- `portal.close` needs no hook: it is refused while a movement must still cross the portal.
- The decision that just ran is never brought back to its own instant.
- `chooseRoutine` (no `utility`) offers only active shelters, as the scorer does.

[word-budget]: # (153)

## `maxEvents`

Minimum: `perActor*actors + plants + water holders + 1`; `perActor` is 2 (utility requires
wellbeing). Smaller budgets refuse `invalid-input` at `payload.maxEvents`. Indivisible groups:

- **Decision group** for due actor `a` at `t`: 0 when unchanged, or
  `max(1, pendingWater(t))` for that lifecycle checkpoint; else
  `integrationEvents(a, t) + pendingPlants(t) + pendingWater(t) + 1 + planEvents`.
  - `integrationEvents(a, t)`: changed needs (`needs.changed`) + pending `wellbeing.integrated`;
    at most `perActor`.
  - `pendingPlants(t)` / `pendingWater(t)`: unintegrated plants / water holders at `t`.
  - 1 means `routine.selected`.
  - `planEvents`: set-out location (0 or 1) + movement event (0 or 1) + stopping location (0 or 1)
    + immediate-arrival events.
- **Arrival or crossing group** at `t`: the wellbeing group size + routine crossings + for each
  arriving actor `b`, (`integrationEvents(b, t)` if not yet integrated in the group) + 1
  (`movement.completed`) + `arrivalEvents(b)`; plus, for each actor `c` crossing a cover without
  completing, (`integrationEvents(c, t)` if needed) + 1.
  - `arrivalEvents(b)`: `location.changed` (0 if already there), plus for food or water
    `resource.consumed` + `needs.relieved` + any `comfort.changed` (both 0 when `q` is 0).
- **Final group**: the minimum above.

If an empty command cannot fit a group, refuse `invalid-input` at `payload.maxEvents`;
otherwise stop before it with a continuation.

[word-budget]: # (203)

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

[Evidence reports](evidence.md#evidence-report-files) check exclusions against facts and relief
arithmetic; [lifecycle](lifecycle.md) covers health death.

[word-budget]: # (280)

## Counterfactual scoring

`replayUtilityCounterfactual` verifies captured scoring and any `utilityAnswer` against the
original menu, then replaces one hunger/thirst level (0..10000) using fixed scoring.
Labelled actual/hypothetical traces exclude outcome links. Identical selections count as
unchanged. Typed refusals, including baseline mismatches, reveal neither trace.
Live commands atomically retain scoring state, manifest, named substream and learned inputs per
draft in `decision_utility_inputs`, each as its difference from the capture before it, starting whole
again after 256 or once the differences outweigh the whole one. Reads rebuild it and check its hash.
Preview reads verify original receipt trace and fork cut; speculative projections retain no inputs.

[word-budget]: # (101)

## Sharing and competition at a holder

Optional `policy.resourceAccess`: at most 64 unique `{objectId, mode: "share" | "compete"}`
holders; IDs trimmed, nonempty, at most 512 characters. Undeclared holders compete.

For simultaneous utility-movement arrivals, `share` divides food/water equally, capped by
`biteQuantity`; remainders follow ascending actor IDs. Only active, non-dying consumers participate;
routines never eat. `compete` awards bites in that order.
Lone/stationary/stopped-walk arrivals retain ordinary consumption.

Spoilage, yield and water integration precede allocation. One frozen allocation serves event-budget
planning and emission. Existing attributed `resource.consumed`/`needs.relieved` events conserve and
replay stock; no persistent reservations or retries.

[word-budget]: # (92)
