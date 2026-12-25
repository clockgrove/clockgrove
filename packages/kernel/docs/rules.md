# Rule evaluation

`evaluateRules(input)` evaluates rules over one kernel transition and returns typed command
intents. Rules are validated inside by the domain's `validateRuleDefinition`. It reads no clock or
randomness, mutates nothing, executes no command and never evaluates the intents it emits.

It returns `{ok: true, result}` or a frozen `{ok: false, error: {code: "invalid-input", path}}`.
Only invalid caller input is refused. Any other internal error throws unchanged.

Packs declare rules ([collections](../../world-pack-sdk/docs/collections.md)). The simulator's
scenario runner evaluates them and executes each intent as a world command
([scenarios](../../simulator/docs/scenarios.md)). The live runtime evaluates them after each
committed command and submits each intent as a world command
([rules on a live world](../../../docs/protocols/rules.md)).

[word-budget]: # (108)

## Input

Exactly these fields:

| Field | Value |
| --- | --- |
| `rules` | Unknown values, validated against `catalog` |
| `catalog` | `{type, version}` entries |
| `transition` | `{from, to, before, after, events}`; `from <= to` are non-negative bigints; `before` and `after` are domain `WorldState` values |
| `cooldowns` | `{ruleId, ruleVersion, lastFiredAt}` (bigint), strictly sorted by rule id (UTF-16 code units), then version |
| `depth` | Non-negative safe integer; 0 for externally caused transitions |
| `startDepth` | Optional non-negative safe integer overriding `depth` for the group at `transition.from` |
| `continuation` | Optional `{schemaVersion: 1, evaluatedThrough}`; bigint, `from <= evaluatedThrough < to` |
| `holdEnd` | Optional boolean; absent or `undefined` is `false` |
| `heldGroup` | Optional `{schemaVersion: 1, at, schedules, events}`; `at` is a bigint equal to `transition.from`; `schedules` a boolean; each event's `simulationTime` equals `at` |

A transition event has a string `type`, a positive safe-integer `schemaVersion`, a bigint
`simulationTime` within `[from, to]` and a plain-record `payload`. Extra fields are allowed, so a
`WorldSemanticEvent` from `executeWorldKernel` is accepted as is.

Refusal paths:

- `input`, `input.<field>` (missing or extra field);
- `input.transition.from`, `input.transition.events[i]` (not a record),
  `input.transition.events[i].schemaVersion`, `input.transition.events[i].simulationTime` (not a
  bigint, or outside `[from, to]`);
- `input.transition.before|after.spatialRegions[i]...` (rejected by the domain `parseSpatialRegion`,
  at its path);
- `input.depth`, `input.startDepth`, `input.cooldowns[i].lastFiredAt`;
- `input.rules[i]` plus the validator path, and `input.rules[i]` for a duplicate `id` and `version`;
- `input.continuation` (not a record), `input.continuation.<field>` (missing or extra field,
  `schemaVersion` not 1, bad `evaluatedThrough`);
- `input.holdEnd` (not a boolean, including `null`);
- `input.heldGroup` (not a record), `input.heldGroup.<field>` (missing or extra field,
  `schemaVersion` not 1, `at` not a bigint equal to `transition.from`, `schedules` not a boolean),
  `input.heldGroup.events[i]...` (as transition events, with `simulationTime` equal to `at`);
- `input.transition`: one simulation-time group of more than `RULE_MAX_FIRINGS` firings.

Long schedule spans are not refused; see [Bounded evaluation](#bounded-evaluation).

[word-budget]: # (308)

## Result

Exactly `intents`, `trace`, `cooldowns` and `complete`, plus `continuation` exactly when `complete`
is `false`. No world state, schedule mutation or semantic event.

A frozen `heldGroup` is present exactly when `holdEnd` is `true` and `complete` is `true`. It is
`{schemaVersion: 1, at, schedules, events}`:

- `at` is `transition.to`.
- `events`: the input `heldGroup` events (only when its `at` equals `transition.to`, i.e.
  `from === to`), then the transition events at `transition.to`, in input order.
- `schedules`: `true` when `to > from`; the input `heldGroup.schedules` when `from === to` and a
  `heldGroup` was given; otherwise `false`.

[word-budget]: # (94)

## Ordering

- A group is every firing of every rule at one [simulation time](../../../docs/world-and-play.md#time). Groups run in ascending time.
- Inside a group, rules run in `id` (UTF-16 code units) then `version` order. Each rule's firings
  run in firing order: events in input order, threshold and geofence subjects by object id.
- Intents and trace follow that order, so permuting `rules` changes nothing.
- The `intentKey` ordinal counts the rule's firings at that same simulation time from 0.

[word-budget]: # (79)

## Firing semantics

- **`event`**: one firing per transition event whose `type` equals `eventType` and `schemaVersion`
  equals `eventVersion`, read as journaled. Each world event type has one version, so a trigger
  on any other version never fires. Firings follow event order. `at` and `firedAt` are the event's own `simulationTime`. The payload is available to
  `field` nodes; a missing own property of the declared type gives `binding-failed`.
- **`schedule`**: one firing per `offsetMs + k * everyMs` in `(from, to]` (an occurrence at `to`
  fires, one at `from` does not). `at` is the occurrence time; `occurrence` is `k`.
- **`threshold`**: per entity present in both states (all, or only `objectId`; by object id).
  `rising` fires when the quantity is below `value` before and at or above it after; `falling` when
  above before and at or below after. Absent entities or quantities are skipped. `at = to`;
  `subject` is the object id; `value` is the quantity after.
- **`geofence`**: per entity present in both states. `entered` fires when the pose is outside the
  named `state.spatialRegions` region before and inside after; `left` the reverse; decided by the
  domain `regionContains`. A pose in another frame, or a region missing from either state, never
  fires.

**Integers.** Rule integers are bigints. An `integer` `field` node and the threshold quantities
(`needs.hunger`, `needs.wetness`, `resource.quantity`, `thing.burning`, `thing.held`) read a bigint as is and a safe-integer number
as the equal bigint (`3` is `3n`). Any other number gives `binding-failed` for a field and is
skipped for a threshold.

Bindings evaluate in declared order with bigint arithmetic only. A false condition gives
`condition-false`.

**Endpoint predicates.** `threshold` and `geofence` compare `before` and `after` and fire at
`transition.to`, so they depend on step size. For exact crossing times, trigger on the
`movement.region-entered`, `movement.region-exited` and `needs.threshold-crossed` events.

[word-budget]: # (293)

## Cooldown, fanout and depth

- Cooldown is threaded in time order inside one call. An emitting firing sets the rule's last firing
  time at once, so later firings in the same call and group see it.
- A firing earlier than `lastFiredAt + cooldownMs` is traced `cooldown`.
- `maxFanout` applies per rule per simulation time. If a rule's firings at one time would emit more
  than `maxFanout` intents, they are traced `fanout-exceeded`, emit nothing and leave the last
  firing time as it was. Its firings at other times still emit.
- A firing whose input `depth` is at or above `maxDepth` is traced `depth-exceeded`.
- Returned `cooldowns` are the input entries with the last emitting firing time of each rule that
  emitted. Emissions dropped by `fanout-exceeded` do not count. The input is never changed.

Event- and schedule-triggered output is identical across step sizes when each event goes with the
transition whose `(from, to]` contains its time (an event at the span start goes to the first
transition) and the returned `cooldowns` feed the next call.

[word-budget]: # (176)

## Intent and trace

A frozen `RuleCommandIntent` has exactly `schemaVersion` (1), `ruleId`, `ruleVersion`,
`commandType`, `commandVersion`, the evaluated `payload`, `firedAt`, `triggerKey`, `depth` (the time
group's depth plus one) and `intentKey` (`<firingKey>/<intent index>`).

`triggerKey` names what fired the rule:

| Trigger | `triggerKey` |
| --- | --- |
| event | the event's string `eventId`, else `<type>@<schemaVersion>/<at>/<index>` (index among the rule's matching events at that time) |
| schedule | the occurrence `(at - offsetMs) / everyMs`, in decimal |
| threshold, geofence | `<to>/<subjectId>` |

`ruleCommandPayload(intent)` is the command payload every executor submits: `schemaVersion` is the
intent's `commandVersion`, and each integer is a bigint for `at`, `observeUntil`, `targetTime` and
`unitsPerSecond`, a number elsewhere when safe.

The trace has one `{ruleId, ruleVersion, firedAt, triggerKey, firingKey, outcome}` per firing.
`firingKey` is `<ruleId>@<ruleVersion>/<firedAt>/<firing ordinal>`. `outcome` is `emitted`,
`condition-false`, `binding-failed`, `fanout-exceeded`, `depth-exceeded`, `cooldown`, `disabled`
or `host-disabled`.

The native pass calls `evaluateRules(input, { captureEvidence: true })` to record the original
decision with each trace. The decision includes evaluated bindings and condition nodes in evaluation
order, the configured budget, the prior firing time available to the cooldown check, and the
group's candidate intent count for emitting or fan-out-suppressed entries. The
[firing inspector](../../../docs/protocols/rules.md#inspect-a-firing) reads the recorded decision.

[word-budget]: # (200)

## Bounded evaluation

One call traces at most `RULE_MAX_FIRINGS` (4096) firings, always whole groups. When the next group
would exceed it, the call stops with `complete: false` and a frozen `continuation`
`{schemaVersion: 1, evaluatedThrough}`, the time of the last processed group. To resume, call again
with the same transition, the returned `cooldowns` and the returned `continuation`; groups at or
before `evaluatedThrough` are skipped. The concatenated output equals that of consecutive smaller
transitions.

[word-budget]: # (72)

## World continuation

A `world.advance` that stops on its budget resumes at the time of its last group, so one same-time
group spans two transitions. The caller:

1. supplies each event with the world call that emitted it, unchanged, in emission order;
2. sets `holdEnd` exactly when the world result is incomplete;
3. passes the returned `heldGroup` and `cooldowns` to the next call.

With `holdEnd`, event- and schedule-triggered firings at `transition.to` are deferred (not traced,
not counted by cooldown) and returned as `heldGroup`. The next call evaluates the group at its
`from` whole: the held events, then its own events at `from`, plus schedule occurrences at `from`
only if `heldGroup.schedules`. With `holdEnd` and `from === to`, the group merges into a new
`heldGroup`. Occurrences in `(from, to]` behave as without a `heldGroup`.

- `threshold` and `geofence` firings stay endpoint predicates at the receiving call's `to` and are
  never held.
- The result for event- and schedule-triggered rules equals one uninterrupted transition, so
  `maxFanout`, cooldown and `intentKey` ordinals match.
- A bounded call (`complete: false`) returns no `heldGroup`. Resume it with the same input, the
  returned `continuation` and `cooldowns`.
- A merged group above `RULE_MAX_FIRINGS` is refused at `input.transition` when evaluated.

[word-budget]: # (200)

## Firing identity

`ruleFiringId({worldId, timelineId, ruleId, ruleVersion, triggerKey, intentKey})` is `rule-firing:`
plus the SHA-256 of the canonical `[worldId, timelineId, ruleId, ruleVersion, triggerKey,
intentKey]`. One intent of one firing on one timeline has one id however often it is evaluated.

This holds only when `triggerKey` is unique on the timeline: an event's `eventId`, a schedule
occurrence, or a threshold or geofence endpoint. The fallback key of an event without `eventId` is
unique only within one call. A caller that executes firings by id must give every trigger event an
`eventId`. The scenario runner does.

[word-budget]: # (93)

## Fuzz test

`test/rules-fuzz.test.ts` generates 300 valid rules and one single-fault variant of each from the
named stream `fuzz` (seed `rule-ast-fuzz-v1`, `ruleFuzzSeed`). Every variant must be refused by
`validateRuleDefinition` with the expected `RuleValidationError` code and path. Every valid rule's
trace and intents must equal those a test-side interpreter derives from this document.

[word-budget]: # (87)
