# Utility policy and scripted cognition

Actors may declare zero or more named meters. Each meter supplies its own weight (default 10000)
and relief settings. Utility reads health from wellbeing and can run without an environment.

`WorldBehaviorPolicy.utility`: optional `UtilityPolicy` (`schemaVersion: 1`), requiring `wellbeing`:

| Field | Contract |
| --- | --- |
| `scorer`, `scorerVersion` | `"clockgrove.routine-utility"`, `1` |
| `expectationWeight`, `travelWeight` | integer basis points, 0–10000 |
| `scaleExpectationByNeed` (optional) | boolean, default false |
| `unitsPerSecond` | positive fixed-point bigint |
| `perceptionRange` | nonnegative fixed-point bigint |
| `biteQuantity` | positive safe integer |
| `ambiguity` (optional) | [Ambiguity declaration](#ambiguity-declaration) |
| `repertoire`, `familySafety` (optional) | [Routine repertoire](#routine-repertoire) |
| `wants` (optional) | [Wants](../../kernel/docs/belief-acts.md#the-wants) |
| `decisionPoints` (optional) | [Decision points](#decision-points) |
| `work` (optional) | [Work](work.md) |

## Scripted cognition

`WorldState.scriptedCognition` is optional and requires the utility policy. It is `{schemaVersion:
1, source: "scripted", entries}`: at most 64 entries sorted by unique `ref` (prefix `scripted:`).
An entry is `{ref, kind: "belief" | "memory", actorId, targetObjectId, value (0 to 10000),
effectiveAt}`, with optional `attributedTo`.

- `validateUtilityPolicy` and `validateScriptedCognition` throw `UtilityValidationError` at
  `policy.utility...` or `state.scriptedCognition...`.
- `scriptedCognitionDisagreement` names the first entry whose actor is unknown, retired or has no
  needs, or whose target is not an active food holder, water holder or shelter. A seller's belief
  may also target an active resource named by its [pricing rule](../../kernel/docs/prices.md)
  when the actor, belief reference and input all match.
- `scriptedAbout` leaves out entries about things that have gone: `withoutThing` and the joining of the
  stored record, which stays as it was at birth, both use it.
- Entries for dead actors (`lifecycle.status: "dead"`) remain recorded but are skipped, never refusing a kernel call.

**Attribution.** `attributedTo` is an object id naming the actor the evidence came from.
`validateScriptedCognition` refuses it at `state.scriptedCognition.entries[i].attributedTo` when it
is not an object id, equals the entry's `actorId`, or sits on a `memory` entry.
`scriptedCognitionDisagreement` names it when that actor is unknown or has no needs. Attributed
entries [count](../../../docs/world-and-play.md#time) only when `effectiveAt <= decisionTime` and `effectiveAt <= death.diedAt`
for a dead attributing actor. Without lifecycle nobody dies.

## Actions and events

`RoutineAction.kind` is `stay`, `seek-food` (optional target), `seek-shelter` or `seek-water`
(target required), a declared routine or [work](work.md). `reduceWorldEvent` applies two version-1 events, which the kernel emits:

- `location.changed` `{objectId, locationId | null, planId}` sets any object's location.
- `needs.relieved` `{objectId, need, sourceObjectId, quantity, value, planId}` sets the named need.

`routine.selected`: version 2, emitted only for material decisions.
`reduceWorldEvent` admits only `worldEventVersion(type)`; `replayWorldEvents` reduces journaled
events without version conversion.

## Ambiguity declaration

`UtilityPolicy.ambiguity` (`AmbiguityDeclaration`) is optional. Without it no planning request is
produced. It is `{schemaVersion, conditions}`: one or two conditions from `AMBIGUITY_CONDITION_KINDS`,
at most one per kind, sorted by kind. `AMBIGUITY_DECLARATION_VERSION` is 2, the only version admitted.

| Condition | Ambiguous when |
| --- | --- |
| `{kind: "score-margin", maxMarginBp}` | `best - second <= best * maxMarginBp / 10000` (bigint division) over the two best eligible candidates. `maxMarginBp` is 0 to 10000; `0` makes only exact ties ambiguous |
| `{kind: "unperceived-target"}` | the selected seek's target has zero `perceived`, `remembered` and `expectation` features, scripted and learned alike. A remembered or believed target is not novel |

`validateUtilityPolicy` refuses at `policy.utility.ambiguity` or below:

- a missing or extra field, or a `schemaVersion` other than 2;
- empty, sparse or too long `conditions` (`...conditions`);
- a condition that is not an object (`...conditions[i]`);
- an unknown, repeated or out-of-order kind (`...conditions[i].kind`);
- a `maxMarginBp` that is missing or not an integer 0 to 10000 (`...conditions[i].maxMarginBp`;
  any other condition field is an extra field at its name).

The kernel reports these as `invalid-input` under `pack.pack.`. `decodeWorldScenario` reads
`maxMarginBp` as a number. The kernel owns the planning request
([utility decisions](../../kernel/docs/utility-decisions.md)).

## Decision points

`UtilityPolicy.decisionPoints` (`DecisionPointsDeclaration`) declares where the decision-model tier
of the [decision ladder](../../../docs/adr/clockgrove-adr-actor-decision-ladder.md) can select a routine.
It is optional and requires `ambiguity`. The declaration is
`{schemaVersion: 1, points}`: 1 to `MAX_DECISION_POINTS` (8) points sorted by unique `id`.

| Field | Contract |
| --- | --- |
| `id` | lowercase identifier, at most 64 characters (`routine.close-call`) |
| `trigger` | `{kind: "score-margin", maxMargin}` (bigint 0 to `FIXED_POINT_LIMIT`; fires on a planning request whose margin is at most it) or `{kind: "declared-ambiguity"}` (fires on any planning request). `DECISION_TRIGGER_KINDS` is the closed set |
| `scope` (optional) | `{actorIds?, archetypes?}`; each list nonempty, unique, sorted, of trimmed strings up to 256 characters. Either list matching admits the actor. Omitted means every actor; empty is invalid |
| `candidates` | always `"kernel-valid"`: the model picks among the kernel's eligible candidates |
| `signatureScope` | `"actor"` or `"archetype"`: whose repeats share a signature |
| `marginBuckets` | `{noneMax, smallMax}` bigints, `noneMax < smallMax`: bucket the top-two gap as `none`, `small` or `large` |
| `features` | feature names shown to the model; sorted, unique, at most 16 |
| `modelAlias` | a configured model alias; the model is configuration, never pack or code |
| `confidenceThreshold` | integer basis points, 0 to 10000; a less confident answer abstains. Recommended: 5500, [calibrated](../../../docs/protocols/shadow-calibration.md) on fixture data |
| `budget` | `{maxCalls, maxMicrousd}` per run |
| `fallback` | always `"utility-top-pick"`: the fixed choice before a live answer |

Malformed declarations refuse at `policy.utility.decisionPoints` or below.
`decodeWorldScenario` and the pack decoder read `maxMargin` as a decimal string. The first point matching
both scope and trigger can select among distinct eligible action keys. The [kernel](../../kernel/docs/utility-decisions.md#planning-requests)
applies the answer or fixed choice. The application owns model admission and the
[shadow runner](../../../docs/protocols/decision-shadow.md).

## Routine repertoire

`UtilityPolicy.repertoire` optionally declares:
`{schemaVersion: 1, choiceStream, timingStream, timingJitterMs, routines}`.
Omit the repertoire when there are no idle habits. Otherwise `routines` has 1..64
entries in unique ascending `kind` order. Each declares a name `kind`, public `words`,
a relative integer `weight` (1..10000), positive signed-64-bit `durationMs` and `where`.
A habit can happen `here`, at a preferred `shelter`, at a known non-shelter `place`,
`outside` the current shelter, or at a known `{objectId}`. Authored names are distinct
from intrinsic actions except that a habit named `rest` at `here` invokes ordinary rest
relief with the pack’s words, weight and duration. Without that habit, positive rest
demand still supplies an independent candidate. Uncomfortable residents always
score positive rest demand separately. The same 64-entry decision input bound used for scripted
evidence limits both routine and safety lists.
`timingJitterMs`: nonnegative signed-64-bit bigint. Distinct stream names: 1..128
characters, declared in pack `randomStreams`. Durations and decision interval plus jitter
must fit signed-64-bit time.

Validation refuses missing/extra fields, malformed values and reordered/duplicate kinds
at `policy.utility.repertoire...`. Entries require own enumerable data properties; accessors
refuse without invocation. SDK refuses undeclared streams.
`decodeWorldScenario` reads `timingJitterMs` and each `durationMs` as canonical decimal strings.
Declared routines extend `RoutineAction`; selection uses named choice/timing draws.

Optional `utility.familySafety` lists groups in priority order. Each declares `kind`,
`words`, `refugeObjectId`, and either explicit `members` (actor IDs) or `dependentStages`
(sorted lifecycle stage names selecting living dependents and parents). Combining
both narrows family membership. It works independently of idle habits. A family may
trigger on separation beyond `maxParentDistance` (nonnegative fixed-point bigint,
decimal string in scenarios) or unprotected rain at `rainIntensityAtLeast` (1..10000
basis points, requires a rain-protecting refuge).

Any group can trigger on `when`, the same physical condition as work. Supply a
`source` of `world`, `actor`, `target` (the refuge) or `{objectId}`, a `path` of
field names or decimal array positions, an `op` of `eq`, `ne`, `lt`, `lte`, `gt` or
`gte`, and a scalar `value`. Bigints compare against canonical decimal strings.
For example, `{"source":{"objectId":"reactor"},"path":["resource","quantity"],"op":"lt","value":10}`
sends the group to its refuge when reactor reserves fall below ten. Missing facts
and private cognition never satisfy a condition. Any one trigger suffices.
