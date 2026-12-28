# Needs, comfort and health

## Policy and state

`policy.wellbeing` is optional and requires `environment` (see the
[domain contract](../../domain/docs/wellbeing.md)). It is `schemaVersion: 1` with no missing or
extra field.

| Field | Value |
| --- | --- |
| `thirstPerInterval`, `healthLossPerInterval`, `healthRecoveryPerInterval` | basis points per decision interval, 0 to 10000 |
| `urgentHunger`, `urgentThirst`, `criticalHealth` | basis points, 1 to 10000 |

`state.wellbeing` is present exactly when the policy has `wellbeing`. It holds one entry per needs
actor in object-id order: `thirst`, `thirstRemainder`, `health`, `healthRemainder`, `comfort`,
`integratedAt`. `integratedAt` equals the actor's `needs.integratedAt`.
`wellbeing.state-matches-policy@1` is a precondition and post-state invariant of every command.

[word-budget]: # (104)

## Rules

- Thirst and health use the same floor-with-remainder arithmetic as hunger and wetness, clamped to
  0 to 10000. Hunger and wetness come from `integrateNeedsWith`.
- An actor is uncomfortable when hunger ≥ `urgentHunger`, thirst ≥ `urgentThirst` or wetness ≥ the
  environment's `discomfortThreshold`. Causes (`hungry`, `thirsty`, `wet`) are sorted.
- Health falls by `healthLossPerInterval` per decision interval while uncomfortable, and rises by
  `healthRecoveryPerInterval` while comfortable. It is critical below `criticalHealth`.
- Every crossing fires at its first millisecond, found by bisection. No random stream is drawn.

[word-budget]: # (87)

## Events

Version 1, one reducer each. Only the exposed actor perceives an authored `dangerWarning`.
Resident dangers use clock barriers. Settle overdue steps after rule edits at the current time.
Record entry, warnings and fatal exposure on `wellbeing.integrated`. Leaving ends the stay.
The last step takes health to zero once per stay and triggers health death under lifecycle rules.
`resource.event-authority.<world command>@1`
allows all four.

| Event | Payload | Effect |
| --- | --- | --- |
| `wellbeing.integrated` | `{objectId, thirst, thirstRemainder, health, healthRemainder, integratedAt, danger?, dangerWarning?}` | Replaces the entry's fields; incidental, emitted wherever `needs.changed` is |
| `needs.threshold-crossed` | `{objectId, need, value}` for `hunger` or `thirst` reaching its urgent level | None |
| `comfort.changed` | `{objectId, comfort, causes}` | Sets the entry's comfort |
| `health.threshold-crossed` | `{objectId, threshold: "critical", direction: "entered" \| "left", health}` | None |

[word-budget]: # (92)

## Systems and decisions

`world.advance` registers one wellbeing system per needs actor and the `world.decision` payload
handler through `createCatchUpRegistry`. It drains `world.decision` items through
`catchUpSchedules` in the same engine calls as the environment and ecology systems.

- A hunger or thirst crossing, a change to uncomfortable, or entry into critical health brings the
  actor's queued decision forward to that time, by one upsert. The engine then drains again and
  runs the decision at the crossing time.
- The next decision is due one `decisionIntervalMs` after the [time](../../../docs/world-and-play.md#time) it ran.
- `world.advance` never moves a decision later. A movement or portal command moves the mover's
  decision, and any decision already due at its start, to its final time
  ([spatial movement](spatial-movement.md#world-time-a-move-passes)).
- Same-time order: phase, weather, exposure, spoilage, stage change, needs crossings (hunger before
  thirst, each in object-id order), comfort changes, health crossings, decision.

[word-budget]: # (142)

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

[word-budget]: # (135)

## Scheduled input

`kind: "scheduled"` carries exactly `scheduled: { schemaVersion: 1, scheduleId, commandId, type:
"world.decision", payload: { schemaVersion: 1, objectId } }`.

- `dispatchWorldDecision(item)` returns the exact input the engine dispatches for a queue item.
  `ids.seed.commandId` must equal its `commandId`.
- The decision must be the first item due, with an unchanged due time.
- The call stops after one decision; continuations are refused.
- An unchanged decision returns its trace and next schedule, with zero events except the
  repertoire+lifecycle checkpoint above.

[word-budget]: # (82)

## Refusals

Frozen, returned, never thrown.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `pack.pack.policy.wellbeing` or below (wrong type, missing or extra field, unknown `schemaVersion`, no `environment`, rate outside 0 to 10000, threshold outside 1 to 10000) | - |
| `invalid-input` | `partition.state.wellbeing` or below (wrong shape, entries out of order, unsupported comfort) | - |
| `precondition-failed` | `state.wellbeing`, `state.wellbeing.entries`, `state.wellbeing.entries[i].objectId`, `.integratedAt`, `.thirstRemainder`, `.healthRemainder`, `.comfort` | `wellbeing.state-matches-policy@1` |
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

[word-budget]: # (298)
