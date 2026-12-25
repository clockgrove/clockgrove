# Scheduler and offline aggregation

`catchUpSchedules(registry, request)` is pure and engine-versioned (`clockgrove-catch-up@1`).
`createCatchUpRegistry` builds its registry. It returns `{ok: true, result}` or `{ok: false,
error}`, never throws, and never mutates its input. Every refusal is a frozen `{code, path,
check?}`.

[word-budget]: # (40)

## Request and result

Records have exactly these keys; missing or extra keys are refused.

| Request field | Meaning |
| --- | --- |
| `engineVersion` | `clockgrove-catch-up@1` |
| `queue` | Schedule items |
| `start`, `target` | Non-negative signed 64-bit bigint times, `start <= target` |
| `budget` | Positive safe integer |
| `cursor` | `null`, or the cursor of a previous call |
| `systems` | `{systemId, at, state}` per continuous system; `systemId` is `kind@version`; `at` equals the cursor position or `start` |
| `results` | `{scheduleId, idempotencyKey, payload}` recorded for externally blocked items |

| Result field | Meaning |
| --- | --- |
| `dispatched` | Scheduled kernel inputs |
| `thresholds` | `{systemId, name, time}` |
| `skipped` | Per-kind summaries |
| `blocked` | Schedule ids |
| `scheduleMutations` | A `cancel` for every consumed item |
| `remaining` | The queue left |
| `systems` | Advanced states |
| `complete`, `cursor`, `nextDueAt` | `cursor` is `null` when complete; `nextDueAt` is the first remaining due time or `null` |

The result also echoes `engineVersion` and is deep-frozen.

[word-budget]: # (189)

## Ordering, budget and cursor

- Due items (`dueAt <= target`) run in canonical `(dueAt, priority, tieBreakKey)` order, whatever
  the input order.
- All continuous systems advance together to each examined item's due time, so thresholds come in
  global time order.
- Exact items, aggregate items, and blocked items with a recorded result each cost one `budget`
  unit. Skippable items and blocked items without a result are free.
- When the budget runs out with a due item left, the call returns `complete: false` and a cursor
  `{engineVersion, start, target, position, queueDigest}`. Feed back `remaining`, `systems` and
  `cursor`.
- Chained bounded calls produce exactly the output of one unbounded call.
- A cursor that disagrees with the request's start, target or queue digest is refused.

[word-budget]: # (125)

## Item classes

| Class | Behaviour |
| --- | --- |
| `exact` | Dispatched once as a scheduled kernel input. |
| `aggregate` | Advances its continuous system; dispatches nothing. |
| `skippable` | Removed and summarised per kind (count, first and last due time). |
| `externallyBlocked` | Stays queued and listed in `blocked` until a result is recorded; then dispatches with payload `{payload, result}`. |

An item named by another item's `supersedes` is dropped without dispatch, as `upsertSchedule`
drops it. A consumed item leaves the queue through its `cancel` mutation, so it never dispatches
twice.

[word-budget]: # (100)

## Continuous systems

A system is `{kind, version, integrate(state, from, to), nextThreshold(state, at)}`.

- State values are safe integers or bigints. Anything else is refused
  (`catch-up.system-integrate@1`).
- `nextThreshold` returns `null` or `{name, time}` with `time` strictly after `at`. The engine
  integrates to each threshold and asks again, so every crossing is reported once.
- A non-forward threshold is refused (`catch-up.system-threshold@1`); a throwing system is refused
  (`catch-up.system@1`).

Kernel systems: [environment](environment.md), [resources and growth](ecology.md),
[needs, comfort and health](wellbeing.md) and [lifecycle](lifecycle.md).

[word-budget]: # (78)

## Dispatch

Handlers are registered by `(kind, payloadVersion)` and map to a kernel input `type` and
`schemaVersion`. Command ids come from the deterministic id source. An unknown kind or system is
`unsupported-input`; an unknown `payloadVersion` or engine version is `unknown-command-version`.

`world.advance` takes `maxInputs` from 1 to 1024 per call. `world.advance` and the
containment commands `object.retire`, `resource.consume` and `resource.transfer` bring a queued
`world.decision` forward when its selected action becomes impossible
([utility decisions](utility-decisions.md)); they never move one later.

The queue helpers in `src/scheduler.ts` are `createScheduleQueue`, `upsertSchedule`,
`cancelSchedule` and `drainSchedulesThrough`. Durable schedules, the timeline [clock](../../../docs/world-and-play.md#time) policy, alarms
and the catch-up Workflow live in the runtime (see the
[runtime runbook](../../../docs/runbooks/runtime.md)).

[word-budget]: # (106)

## Refusals

`-` means no `check`.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `request`, or the field, e.g. `request.budget`, `request.queue[i].dueAt`, `request.cursor.position`, `request.results[i].payload` (wrong type, missing or extra key, bad time, bad budget) | - |
| `invalid-input` | `request.target` | `catch-up.time-order@1` |
| `invalid-input` | `request.queue[i]` | `catch-up.queue-scope@1` |
| `invalid-input` | `request.queue[i].id` | `catch-up.queue-duplicate@1` |
| `invalid-input` | `request.queue` | `catch-up.queue-ordering@1` |
| `invalid-input` | `request.cursor.queueDigest`, `request.cursor.target` | `catch-up.cursor@1` |
| `invalid-input` | `request.results[i].scheduleId` | `catch-up.result-target@1`, `catch-up.result-blocked@1`, `catch-up.result-duplicate@1` |
| `invalid-input` | `request.systems[i].systemId` | `catch-up.systems-duplicate@1` |
| `invalid-input` | `request.queue[i].kind` | `catch-up.system-state@1` |
| `invalid-input` | `request.systems[i].at` | `catch-up.systems-time@1` |
| `unknown-command-version` | `request.engineVersion`, `request.cursor.engineVersion`, `request.queue[i].payloadVersion` | - |
| `unsupported-input` | `request.queue[i].catchUpClass`, `request.queue[i].kind`, `request.systems[i].systemId` | - |
| `unsupported-input` | `request.queue[i].catchUpClass` | `catch-up.dispatch-class@1` |
| `check-error` | `request.systems[i].state.<name>` | `catch-up.system-integrate@1` |
| `check-error` | `request.systems[i]` | `catch-up.system-threshold@1`, `catch-up.system@1` |
| `handler-failed` | `engine` | `catch-up.engine@1` |
| `duplicate-registration`, `missing-registration-part` | `payloads[i]`, `systems[i]` (from `createCatchUpRegistry`) | - |

The `scheduler` section of the [evidence reports](evidence.md#evidence-report-files) records six
differential pairs (continuous steps vs aggregate, sleep/reactivation, pause/resume, superseded vs
replacement, retried call, bounded vs unbounded) and seeded sequences from stream `scheduler`.

[word-budget]: # (292)
