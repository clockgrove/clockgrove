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

**Effective entries.** Entries apply to their `actorId` when `effectiveAt <= decisionTime`.
Keep the highest 64 effective scripted/learned entries by `value`, then lower `ref`.

**Attribution.** Scripted beliefs may name another needs actor as `attributedTo`; memories,
self-attribution and non-ids refuse. Evidence counts unless attribution's actor died before
`effectiveAt`; equality counts. Without lifecycle state nobody dies.

## Candidates, features and score

`utility` replaces `chooseRoutine` with registry candidates (`stay@1`, `seek-food@1`,
`seek-water@1`, `seek-shelter@1`; scorer `clockgrove.routine-utility@1`): `stay`, then active
food, water and shelter targets in ObjectId order.
With `repertoire`, comfortable actors draw weighted rest, groom, play, investigate or den trips;
discomfort/reflexes retain priority. Dispatch draws choice then timing, normalizing by +2147483648.
Choice modulo eligible weights wins at `bestSeek+1`; duration plus timing modulo
`(timingJitterMs+1)` sets its deadline (needs: interval). Overflow refuses `precondition-failed`
at `schedules[i].dueAt`. Rest/groom/play stop walks.
Investigate/leave target reachable non-actor, non-shelter objects; leaving requires shelter.
Destinations rank Personality favourites minus aversions, then capped effective belief confidence.
Return breaks ties by ObjectId; investigate/leave draw among ties. Destinations require sight
or effective cognition; candidates record `perceived`, `remembered`, `expectation` and evidence refs.
Each scoring call caches destination plans; trial and material calls score independently.
Routine arrivals never eat. Counterfactuals restore captured streams.

`utility.familySafety` uses canonical lifecycle stages/parent links for living dependents and active
living parents sharing space/frame. Current movement positions at decision time trigger rendezvous
when any relevant parent exceeds `maxParentDistance`, or rain reaches `rainIntensityAtLeast` while
the child lacks effective intrinsic or occupied shelter protection. Rain protection works without
living parents; occupancy semantics match needs integration.
Affected members override needs/reflexes/discretionary routines with `return-den` to the shared
refuge, resting only at its exact pose anchor. Safety and discretionary returns to this refuge
complete only there while suitable, even after rechecks clear separation; arrival occupies refuge. Other returns/`seek-shelter`
complete anywhere under target cover. The refuge must be active, stationary, protective, reachable,
and share actor space/frame; otherwise preserve the original selection.
Overrides preserve exactly the choice/timing draws and recheck after normal interval plus timing
jitter. No state, schedule kind or action vocabulary is added.

Features (bigints):

| Feature | Value |
| --- | --- |
| `hunger`, `thirst`, `wetness`, `rain`, `health` | the actor's current values |
| `uncomfortable` | 10000 or 0 |
| `U` | 10000 when comfortable, else `20000 - health` |
| `travelMs` (targeted action) | planned travel time |
| `perceived` (targeted action) | 10000 when within `perceptionRange`, else 0 |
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

Base policy supplies `hungerWeight` and `shelterWeight`.
Personality traces `preferences`/`aversions`: matching target IDs contribute 10000, otherwise 0.
Without Personality, omit both inputs; they contribute 0.

First applicable exclusion: `outside-current-space-or-frame`,
`not-perceived` (out of range and no effective entry), `believed-unavailable` (unseen food whose
belief is contradicted, with no effective belief), `unavailable` (quantity 0), `no-rain-protection`,
`unreachable` (no plan). The shelter reflex limits the pool to eligible
shelters when wetness is at least `environment.shelterReflexThreshold` (9000 when undeclared); the
rule-based chooser uses the same threshold. Ties use `actionKey`. `seek-water` requires a target;
`seek-food` may carry one.

### Unseen food

Judgement requires `learnedCognition.assumedFreshness` and `contradicted` (the world's belief policy
learns). `unseenFoodJudgement` admits only unperceived `seek-food` targets sharing actor space/frame.

- **Believed**: an effective entry of kind `belief` (scripted or learned) names the target.
  `freshness` and `need` use `assumedFreshness`. Omit `unavailable`: quantity is unknown.
  Other exclusions and ref recording apply.
- **Disbelieved**: no effective belief, but a `contradicted` entry for actor and target is effective.
  `freshness` is `assumedFreshness` and the candidate is excluded as `believed-unavailable` (still
  `not-perceived` when it has no effective entry at all). The contradicted refs join `beliefRefs`.
- **Neither**, a perceived target, water, shelter, or judgement off: the rules above, unchanged.

**Trace.** `DecisionTrace` fields:

- `policyVersion` is `<policy.version>/clockgrove.routine-utility@1`;
- every candidate carries its features, score and exclusion;
- `perceptionRefs` are `perceived:<objectId>@<time>`;
- `beliefRefs` and `memoryRefs` are the sorted effective refs;
- `randomDraws` records repertoire choice and timing draws; otherwise empty;
- `outcomeLinks` are `plan:<objectId>@<time>`, plus the movement id when a plan starts, replans or
  completes at once.

## Planning requests

Choice order: reflex, utility scoring, then planning requests for declared ambiguity/novelty.
With `policy.utility.ambiguity` ([domain contract](../../domain/docs/utility.md#ambiguity-declaration)),
check every dispatched `utility`-tier decision after finalizing its trace; never check `reflex`.
Record the first matching condition in kind order.

Declaration version 2, the only one admitted:

- `score-margin`: requires at least two eligible candidates; selection-ordered top-two gap
  `<= best * maxMarginBp / 10000` (bigint division). `maxMarginBp: 0` requires ties.
- `unperceived-target`: selected seek target has `perceived`, `remembered`, `expectation` all 0.
  Remembered/believed targets outside view are not novel.

Emit a `planning-request` draft immediately after the `routine` draft:

`{schemaVersion: 1, requestId, status: "recorded", objectId, simulationTime, commandId,
policyVersion, ambiguityVersion, condition, candidates, fallbackAction}`

- `commandId` is the dispatched `world.decision` command; `requestId` is `planning_<fnv1a64>` of
  `["clockgrove-planning-request-v1", commandId]`.
- `ambiguityVersion` is the declaration's `schemaVersion` (2).
- `condition` is `{kind: "score-margin", maxMarginBp, margin}` or `{kind: "unperceived-target",
  targetObjectId}`; `margin` is the raw top-two gap.
- `candidates` are the trace's eligible candidates in order, with features and scores;
  `fallbackAction` is the trace's `selectedAction`.

Requests change no event/schedule/state: fallback is already selected, journaled and planned.
Live steps/fast-forward record identical requests; undeclared ambiguity produces none.
`WorldKernelResult.decisionDrafts` retains `DecisionDraft<DecisionTrace>`; readers select by `kind`.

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

## Material decisions

Score, trace and reschedule every decision. Material decisions change actions or emit plan events.
Repeated plans emit no selection events; lifecycle checkpoints may integrate water.

- Integration is split-independent, so material events and final state do not change; only
  `revision` and incidental integration events differ.
- The trace equals the journaled case except `inputRevision`.
- An unchanged scheduled `world.decision` emits no action event and upserts its schedule. With repertoire and lifecycle, pending water integrations and any necessary `time.advanced` commit the observed horizon; moving commands omit this checkpoint.
- Otherwise `simulationTime` stays unchanged; projections integrate from their `integratedAt`.

**`routine.selected@2`.** Once per material decision, payload `{objectId, action}` sets
`selectedAction`. Replay/rule evaluation read journaled events, refusing or skipping versions other
than 2.

## Same-time order

Health crossings, then routine region crossings, then arrivals in object-id order
(`movement.completed`, `location.changed`, `resource.consumed`, `needs.relieved`,
`comfort.changed`), then decisions. A decision emits `routine.selected`, then its plan:

- a new seek: set-out `location.changed`, then `movement.started`;
- a `stay` that stops a walk: `movement.interrupted`, then the stopping `location.changed`;
- a walk stopped at its new target: `movement.interrupted`, then the arrival.

An arrival does not bring its own actor's decision forward.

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

## `maxEvents`

The minimum is `perActor*actors + plants + water holders + 1`, with `perActor` 2 (utility requires
wellbeing). Smaller is `invalid-input` at `payload.maxEvents`. Groups are indivisible and sized
exactly before emission:

- **Decision group** for due actor `a` at `t`: 0 when unchanged, or
  `max(1, pendingWater(t))` for that lifecycle checkpoint; else
  `integrationEvents(a, t) + pendingPlants(t) + pendingWater(t) + 1 + planEvents`.
  - `integrationEvents(a, t)`: 0 to `perActor` (`needs.changed` if needs change, plus
    `wellbeing.integrated` if not yet integrated at `t`).
  - `pendingPlants(t)` / `pendingWater(t)`: plants / water holders not yet integrated at `t`.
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


## Counterfactual scoring

`replayUtilityCounterfactual` verifies captured scoring inputs before replacing one hunger/thirst
level (0..10000). It returns labelled actual/hypothetical traces or typed refusals; baseline mismatch
reveals neither. Scope excludes post-selection outcome links. Unchanged means identical selection.
Each live command atomically retains the scoring state, manifest, named random substream and
learned inputs per committed draft in `decision_utility_inputs`. Preview readers verify the original receipt trace and fork cut.
Speculative projections retain no inputs.

## Sharing and competition at a holder

The optional behaviour-policy `resourceAccess` list declares at most 64 unique
`{objectId, mode: "share" | "compete"}` holders. IDs are trimmed, nonempty and at most
512 characters. Undeclared holders retain competition.

For actors completing utility movement to the same food or water holder at the same instant,
`share` divides the available stock equally, capped by `utility.biteQuantity` per actor.
Ascending actor ID receives each remaining unit. Only active, non-dying actors whose arrival
would consume participate; routine arrivals that do not eat receive no allocation.
`compete` uses the existing ascending actor-ID arrival order, each taking up to a bite from
the remaining stock. A lone arrival takes its ordinary bite. Stationary decisions and walks
stopped at their target keep their existing immediate consumption semantics.

Allocation uses inventory projected through that instant's spoilage, plant yield and water integration and is frozen
for both event-budget reservation and actual emission. Existing `resource.consumed` and
`needs.relieved` events retain consumer attribution, conservation and replay. This adds no
reservation, persistent allocation record or retry loop.
