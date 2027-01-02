# Decision points in scenario runs and goldens

A pack declares decision points in `policy.utility.decisionPoints`
([contract](../../domain/docs/utility.md#decision-points)); the kernel resolves them on planning
requests ([kernel](../../kernel/docs/utility-decisions.md#planning-requests)). This page covers what a
scenario run (`clockgrove pack check`, `pack test`, `simulate scenario`) records when one is reached
and how that shows in a golden diff.

## The record

A run's `decisions` list ([bundle](../../simulator/docs/scenarios.md#bundle)) holds
`{call, kind: "decision-point", decision, randomDraws: [], scriptedRefs}` right after the `routine`
record of the same decision, where its `planning-request` record would otherwise be. That
`planning-request` record no longer appears. A planning request that no point matched still records
`planning-request`. A pack without decision points gets byte-identical outputs.

`decision` is `{schemaVersion: 1, requestId, objectId, simulationTime, commandId, pointId, menu, fallback, answer, choice}`:

| Field | Meaning |
| --- | --- |
| `requestId` | the planning request it answered |
| `objectId` | the deciding actor |
| `pointId` | the id of the first matching point |
| `menu` | candidate keys in kernel order, each `<action kind>:<target object id or empty>` (`stay:`, `seek-food:sec.crate`) |
| `fallback` | the key of the utility top pick (the point's `fallback: "utility-top-pick"`) |
| `answer` | `no-model` when no answer was supplied (always under `pack check`, which runs no model); otherwise the kernel status `picked`, `invalid` or `unavailable` |
| `choice` | the key the kernel applied: `fallback` unless a model picked a menu key |

## Reading a golden diff

A golden (`goldens/<scenario>.json`) is a hash reference of the bundle
([CLI](../../simulator/docs/cli.md#scenario-and-diff),
[reviewing a changed reference](../../simulator/docs/conformance.md#reviewing-a-changed-reference)).
Adding, removing or changing a decision point, or changing scores so a point is or is not reached,
changes the run's `decisions` part:

- `simulate scenario` reports `golden.difference.paths` such as `bundle.runs[main].decisions`; the
  conformance `golden-match` failure names `runs[main].decisions`.
- `simulate diff <expected> <actual>` of the two full outputs
  ([CLI](../../simulator/docs/cli.md#simulate-diff-a-b)) names paths such as
  `document.runs[0].decisions[1].kind` (a `planning-request` became a `decision-point`, or back) or
  `document.runs[0].decisions[1].decision.choice`.

| Changed | Means |
| --- | --- |
| `kind` | a point now matches, or no longer matches, that planning request |
| `pointId` | another point now matches first |
| `menu` | the candidate set or its order changed |
| `fallback`, and `choice` with `answer: "no-model"` | the utility top pick changed |
| `choice` with `answer: "picked"` | the model picked another menu key |

Offline, `answer` is `no-model` and `choice` always equals `fallback`. A point whose `choice` equals
the old run's selection, with `events` and `finalState` unchanged, proves the fallback keeps behaviour
stable; a change meant to touch only decisions must leave those parts alone
([golden review workflow](../../simulator/docs/conformance.md#golden-review-workflow)).
