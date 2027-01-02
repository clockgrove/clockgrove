# Needs, comfort and health

## Rules

The [actor component and wellbeing policy](../../domain/docs/wellbeing.md) define each resident's
meters and health. Floor division carries a nonnegative remainder across integrations. A rain-driven
meter scales the denominator by 100,000,000 for the two protection and intensity factors.
Values clamp to 0 through 10000. Every urgent and harm crossing splits integration at its first
millisecond, found by bisection. Concurrent harmful needs apply the health loss rate once.
No random stream is drawn.

## Events

Version 1, one reducer each. Only the exposed actor perceives an authored `dangerWarning`.
Resident dangers use clock barriers. Settle overdue steps after rule edits at the current time.
Record entry, warnings and fatal exposure on `wellbeing.integrated`. Leaving ends the stay.
The last step takes health to zero once per stay and triggers health death under lifecycle rules.
`resource.event-authority.<world command>@1`
allows all four.

| Event | Payload | Effect |
| --- | --- | --- |
| `wellbeing.integrated` | `{objectId, health, healthRemainder, integratedAt, danger?, dangerWarning?}` | Replaces the entry's fields; incidental, emitted wherever `needs.changed` is |
| `needs.threshold-crossed` | `{objectId, need, value}` for a meter reaching its urgent level | None |
| `comfort.changed` | `{objectId, comfort, causes}` | Sets the entry's comfort |
| `health.threshold-crossed` | `{objectId, threshold: "critical", direction: "entered" \| "left", health}` | None |

## Systems and decisions

`world.advance` registers one wellbeing system per actor and the `world.decision` payload
handler through `createCatchUpRegistry`. It drains `world.decision` items through
`catchUpSchedules` in the same engine calls as the environment and ecology systems.

- An urgency crossing, a change to uncomfortable, or entry into critical health brings the
  actor's queued decision forward to that time, by one upsert. The engine then drains again and
  runs the decision at the crossing time.
- The next decision is due one `decisionIntervalMs` after the [time](../../../docs/world-and-play.md#time) it ran.
- `world.advance` never moves a decision later. A movement or portal command moves the mover's
  decision, and any decision already due at its start, to its final time
  ([spatial movement](spatial-movement.md#world-time-a-move-passes)).
- Same-time order: phase, weather, exposure, spoilage, stage change, needs crossings (name then object id), comfort changes, health crossings, decision.

## `maxEvents`

The minimum is `perActor*actors + plants + water holders + 1`. `perActor` is 2 with wellbeing
(`needs.changed` and `wellbeing.integrated`) and 1 without. Smaller is `invalid-input` at
`payload.maxEvents`, as is a group that cannot fit an empty budget.

| Group | Counts |
| --- | --- |
| Crossing | `perActor` per concerned actor, plus one per exposure change, crossings, comfort, health, environment and ecology events |
| Decision | The actor's integration events, plant integrations and `routine.selected`; unchanged decisions are empty except the checkpoint below ([utility decisions](utility-decisions.md)) |
| Final | The minimum above: every integration plus `time.advanced` |

A call stops before a group it cannot fit, retaining prior upserts in its continuation.
Unchanged repertoire+lifecycle decisions atomically budget pending water integrations and, only
if those do not advance time, `time.advanced`. Movement commands omit this checkpoint.

## Scheduled input

`kind: "scheduled"` carries exactly `scheduled: { schemaVersion: 1, scheduleId, commandId, type:
"world.decision", payload: { schemaVersion: 1, objectId } }`.

- `dispatchWorldDecision(item)` returns the exact input the engine dispatches for a queue item.
  `ids.seed.commandId` must equal its `commandId`.
- The decision must be the first item due, with an unchanged due time.
- The call stops after one decision; continuations are refused.
- An unchanged decision returns its trace and next schedule, with zero events except the
  repertoire+lifecycle checkpoint above.

## Refusals

Frozen, returned, never thrown.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `pack.pack.policy.wellbeing` or below (wrong type, missing or extra field, unknown `schemaVersion`, no `environment`, rate outside 0 to 10000, threshold outside 1 to 10000) | - |
| `invalid-input` | `partition.state.wellbeing` or below (wrong shape, entries out of order, unsupported comfort) | - |
| `precondition-failed` | `state.wellbeing`, `state.wellbeing.entries`, `state.wellbeing.entries[i].objectId`, `.integratedAt`, `.healthRemainder`, `.comfort` | `wellbeing.state-matches-policy@1` |
| `invariant-violated` | the same paths | `wellbeing.state-matches-policy@1` |
| `invalid-input` | `input.scheduled`, `input.scheduled.<key>` (missing or extra key, bad payload), `input.scheduled.scheduleId` (unknown), `input.scheduled.commandId` (not the engine's, or a retry after the decision ran), `input.scheduled.payload.schemaVersion`, `input.scheduled.payload.objectId` (not the item's actor), `ids.seed.commandId`, `continuation`, `schedules` | - |
| `unknown-command-version` | `input.scheduled.type`, `input.scheduled.schemaVersion` | - |
| `precondition-failed` | `input.scheduled.scheduleId` (not first due, or brought forward) | `world.decision.first-due@1` |
| `unsupported-input` | `input.kind` (neither `command` nor the scheduled input) | - |
| `invalid-input` | `payload.maxEvents` | - |
| `check-error` | `request.systems[i]` (a wellbeing system throws) | `catch-up.system@1` |
| `handler-failed` | `handler` | - |
| `reducer-failed` | `events[i]` | - |

The wellbeing bodies are in `wellbeing-node.json` and `wellbeing-workers.json`, the summary in
`comparison.json` (see [evidence report files](evidence.md#evidence-report-files)). Death from
health is in [lifecycle](lifecycle.md).
