# Utility policy and scripted cognition

`WorldBehaviorPolicy.utility` is an optional `UtilityPolicy` (`schemaVersion: 1`) that requires
`wellbeing`:

| Field | Contract |
| --- | --- |
| `scorer`, `scorerVersion` | `"clockgrove.routine-utility"`, `1` |
| `thirstWeight`, `expectationWeight`, `travelWeight` | integer basis points, 0 to 10000 |
| `unitsPerSecond` | positive fixed-point bigint |
| `perceptionRange` | nonnegative fixed-point bigint |
| `biteQuantity` | positive safe integer |
| `hungerReliefPerUnit`, `thirstReliefPerUnit` | integers, 1 to 10000 |
| `ambiguity` (optional) | [Ambiguity declaration](#ambiguity-declaration) |
| `repertoire` (optional) | [Routine repertoire](#routine-repertoire) |
| `decisionPoints` (optional) | [Decision points](#decision-points) |

## Scripted cognition

`WorldState.scriptedCognition` is optional and requires the utility policy. It is `{schemaVersion:
1, source: "scripted", entries}`: at most 64 entries sorted by unique `ref` (prefix `scripted:`).
An entry is `{ref, kind: "belief" | "memory", actorId, targetObjectId, value (0 to 10000),
effectiveAt}`, with optional `attributedTo`.

- `validateUtilityPolicy` and `validateScriptedCognition` throw `UtilityValidationError` at
  `policy.utility...` or `state.scriptedCognition...`.
- `scriptedCognitionDisagreement` names the first entry whose actor is unknown, retired or has no
  needs, or whose target is not an active food holder, water holder or shelter.
- An entry whose actor has died (`lifecycle.status` `"dead"`) is skipped. It stays in the record and
  never makes a kernel call refuse.

**Attribution.** `attributedTo` is an object id naming the actor the evidence came from.
`validateScriptedCognition` refuses it at `state.scriptedCognition.entries[i].attributedTo` when it
is not an object id, equals the entry's `actorId`, or sits on a `memory` entry.
`scriptedCognitionDisagreement` names it when that actor is unknown or has no needs. An attributed
entry counts at a decision only when `effectiveAt` is at or before the decision time and the
attributing actor had not died before `effectiveAt` (`effectiveAt > death.diedAt` never counts).
Without a lifecycle policy nobody dies.

## Actions and events

`RoutineAction.kind` is `stay`, `seek-food` (optional target), `seek-shelter` or `seek-water`
(target required). `reduceWorldEvent` applies two version-1 events, which the kernel emits:

- `location.changed` `{objectId, locationId | null, planId}` sets any object's location.
- `needs.relieved` `{objectId, need, sourceObjectId, quantity, value, planId}` sets the named need.

`routine.selected` is version 2; the kernel emits it only for a material decision.
`reduceWorldEvent` accepts each event type only at `worldEventVersion(type)`, its one version, and
refuses any other. `replayWorldEvents` reduces each event as journaled; nothing converts a version.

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
  any other condition field, such as `maxMargin`, is an extra field at its name).

The kernel reports these as `invalid-input` under `pack.pack.`. `decodeWorldScenario` reads
`maxMarginBp` as a number. The kernel owns the planning request
([utility decisions](../../kernel/docs/utility-decisions.md)).

## Decision points

`UtilityPolicy.decisionPoints` (`DecisionPointsDeclaration`) declares where the decision-model tier
of the [decision ladder](../../../docs/adr/clockgrove-adr-actor-decision-ladder.md) runs in shadow
mode. It is optional and requires `ambiguity`; without it no shadow tier runs. It is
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
| `confidenceThreshold` | integer basis points, 0 to 10000; a less confident answer abstains |
| `budget` | `{maxCalls, maxMicrousd}` per run |
| `fallback` | always `"utility-top-pick"`: the choice utility already took |

`validateUtilityPolicy` refuses a malformed declaration at `policy.utility.decisionPoints` or below.
`decodeWorldScenario` and the pack decoder read `maxMargin` as a decimal string. The application owns
the runner ([decision shadow](../../../docs/protocols/decision-shadow.md)).

## Routine repertoire

`UtilityPolicy.repertoire` is an optional immutable author declaration:
`{schemaVersion: 1, choiceStream, timingStream, timingJitterMs, routines}`.
`routines` contains exactly six entries in this order: `groom`, `investigate`, `leave-den`,
`play`, `rest`, `return-den`. Each entry is exactly `{kind, weight, durationMs}`;
`weight` is integer basis points 1..10000 and `durationMs` is a positive signed-64-bit bigint.
`timingJitterMs` is a nonnegative signed-64-bit bigint. The two stream names are distinct,
nonempty strings of at most 128 characters, declared in the pack's `randomStreams`.
The fixed six kinds and bounded names bound metadata and candidate enumeration.

Validation refuses missing or extra fields, malformed values and reordered or duplicate kinds
at their exact `policy.utility.repertoire...` path. Routine entries must be own enumerable data
properties; validation rejects accessors without invoking them. The SDK additionally refuses undeclared
streams. `decodeWorldScenario` reads `timingJitterMs` and each `durationMs` as canonical decimal strings.
This declaration does not yet extend `RoutineAction` or change kernel execution; absent declarations
preserve existing policies and behavior. Named-stream routine execution is a subsequent Objective part.
