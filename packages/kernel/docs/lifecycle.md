# Lifecycle: reproduction, aging and death

The lifecycle layer is active exactly when `policy.lifecycle` is present, which requires
`policy.wellbeing`. Domain types and validators are in `packages/domain/src/lifecycle/` (see the
[domain contract](../../domain/docs/lifecycle.md)); the kernel owns systems, events and checks.

[word-budget]: # (37)

## Policy and state

`LifecyclePolicy` is `schemaVersion` 2, the only version admitted: `kinds`, each listing the
pinned archetype ids `id@version` that follow it. A kind (`LifecycleKind`) holds:

| Field | Rule |
| --- | --- |
| `stages` | 2 to 16 named stages; `startsAtAgeMs` starts at `0n` and strictly increases |
| `lifespanMs` | above the last stage start, at most 2^53 |
| `deathHealth` | 0 to 10000, below `wellbeing.criticalHealth` |
| `reproduction` | `fertileStages`, `conceptionIntervalMs`, `conceptionChance` (basis points), `coParent` (`required` or `none`), `gestationMs`, `gestationMilestones` (strictly between 0 and `gestationMs`), `cooldownMs`, `maxPopulation` (1 to 128) |
| `seasonal` | optional: `yearLengthMs`, `seasons`, `conceptionSeasons` |
| `successorRule` | `null` or a name |

- Every rule reads the kind of the actor's own archetype. An actor in no kind has a lifecycle entry
  but is frozen at stage 0: no death, gestation, conception or lifecycle event, and never a
  co-parent.
- A child takes its gestating parent's archetype, and so its kind.
- `state.lifecycle` (`LifecycleState`) holds `households` and one entry per Needs actor, sorted by
  object id: `bornAt`, `stageIndex`, `householdId`, `parentIds`, `generation`, `gestation`,
  `conceptions`, `lastBirthAt`, `death`. Times are bigint `SimTimeMs`.
- Entities, entries and households are sorted on decoding, so input order does not matter.

[word-budget]: # (207)

## Events

Version 1, one reducer each, owner `clockgrove.world`, allowed by
`resource.event-authority.<world command>@1`.

| Event | Payload and effect |
| --- | --- |
| `lifecycle.conceived` | `{objectId, coParentId, childId, dueAt}`; `randomDraws` holds the draw |
| `lifecycle.gestation-milestone` | `{objectId, childId, milestoneIndex, milestoneName}` at `conceivedAt + atMs` |
| `lifecycle.born` | `{childId, gestatingParentId, coParentId}` at `dueAt`. Adds the child (active, parent's space, archetype and pose, zero needs) with wellbeing and lifecycle entries |
| `lifecycle.stage-changed` | `{objectId, stageIndex, stageName}` at `bornAt + startsAtAgeMs`, one per stage in order |
| `lifecycle.died` | `{objectId, cause: "health" \| "lifespan", health, lost?}`. `lost` counts a [group](../../domain/docs/amounts.md#acts). Sets status `dead`, records `death: {diedAt, cause}`, clears gestation |
| `lifecycle.successor-intended` | `{objectId, successorId, rule}` right after each death when `successorRule` is not `null` |

[word-budget]: # (130)

## Conception

Conception is tried at every positive multiple of `conceptionIntervalMs` (from time 0) for each
living actor, in object-id order. The first exclusion that applies wins: `not-fertile-stage`,
`gestating`, `cooldown`, `out-of-season`, `no-co-parent`, `population-cap`.

- A required co-parent is the first other living actor, by object id, of the same household and
  archetype, fertile under its kind, not a parent, child or sibling of the actor.
- `maxPopulation` counts the living and gestating of the actor's kind.
- A global bound of 128 counts every entity, objects made in play included, less the dead
  `removableLifecycleDead` lists, plus this time's births and pending gestations. It is unchanged
  by the larger world bound (#1928), so existing worlds conceive and draw as before. Cumulative
  lives never stop reproduction.
- An excluded candidate draws nothing. Others draw one value from the `lifecycle` stream and
  conceive when `BigInt.asUintN(32, rawValue) % 10000n < BigInt(conceptionChance)`.
- Every attempt is a `lifecycle.conception` decision draft: candidate, exclusion or draw, outcome.

Only the `lifecycle` stream advances. Without `policy.lifecycle` the returned random state equals
the input.

[word-budget]: # (174)

## Death and the lineage

- Health death is at the first millisecond health ≤ `deathHealth`. Lifespan death is at
  `bornAt + lifespanMs`. If both coincide, the cause is `health`.
- A death cancels the actor's `world.decision` item, interrupts an active movement
  (`movement.interrupted` right before `lifecycle.died`) and removes the actor from later systems.
- Each birth upserts the child's `world.decision` item, due at `bornAt + decisionIntervalMs`.
- The dead stay in `state.entities` with their lifecycle entries until a birth finds the lifecycle
  record or the entities at 128 (objects included). That `lifecycle.born` first moves
  every dead actor nothing else names to `state.lifecycle.lineage` (at most 1,024; earliest
  unnamed dead leave first; the journal keeps their events). Why's attribution and family links
  read the lineage.
- `object.immutable-scope@1` and `movement.scope@5` let an entity leave state only this way.
- A movement or portal command that passes lifecycle times plans them in the same stream order
  ([spatial movement](spatial-movement.md#world-time-a-move-passes)).

[word-budget]: # (154)

## Ids and successors

`lifecycleChildId(gestatingParentId, ordinal)`, `lifecycleScheduleId(childId)` and
`lifecycleSuccessorId(predecessorId, rule)` are pure functions of their arguments.
`requestSuccessorIntent(state, policy, deceasedId)` returns a frozen `{schemaVersion: 1, kind:
"lifecycle.successor", predecessorId, successorId, rule}`, or a frozen `{code, path}` refusal for a
living actor, an unknown id or a `null` rule. A successor id never names an entity; the kernel only
records the intent.

[word-budget]: # (59)

## Ordering and budgets

Same-time order: health crossings, then `lifecycle.died` (each followed by its
`lifecycle.successor-intended`), `lifecycle.stage-changed`, `lifecycle.gestation-milestone`,
`lifecycle.born`, `lifecycle.conceived` (each in object-id order), then routine region crossings,
arrivals and decisions.

A lifecycle [time](../../../docs/world-and-play.md#time) group is atomic under `maxEvents`. Its size is:

- one event per lifecycle action;
- one per death for the successor intent;
- for an actor with an active movement, its pending crossings plus `movement.interrupted`;
- one `surface.carried-drained` for a dying actor holding carried matter ([surfaces](surfaces.md)).

A group that does not fit is not emitted, and the stopped call rolls back the `lifecycle` stream
with it. An empty budget that cannot fit one group is refused at `payload.maxEvents`.

A continuation's identity covers every named stream. A stopped call records it over the rolled-back
`updatedRandomState`. A continuation with a different `lifecycle` position is `invalid-input` at
`continuation`.

A long run of `calls` kernel calls, `D` routine decisions and `M` material lifecycle events emits at
most `calls + 4 * D + 2 * M` events.

[word-budget]: # (166)

## Refusals

Frozen, returned, never thrown.

| Code | Path | Check |
| --- | --- | --- |
| `invalid-input` | `pack.pack.policy.lifecycle` or below (wrong shape, a `schemaVersion` other than 2, no `wellbeing`, number where a bigint is required, stage count outside 2 to 16, first stage not `0n`, stages not increasing or duplicated, bad `lifespanMs`, `deathHealth` out of range or not below `criticalHealth`, `conceptionChance` outside 0 to 10000, `maxPopulation` outside 1 to 128, empty or unknown `fertileStages`, milestones at `0n` or `gestationMs`, bad `coParent`, seasonal hook or `successorRule`) | - |
| `invalid-input` | `partition.state.lifecycle` or below (wrong shape, entries out of order or duplicated) | - |
| `invalid-input` | `randomState.lifecycle` (policy without the stream) | - |
| `invalid-input` | `continuation` (lifecycle stream position differs) | - |
| `invalid-input` | `input.scheduled.scheduleId` (scheduled decision of a dead actor) | - |
| `precondition-failed` | `state.lifecycle`, `state.lifecycle.entries`, `.entries[i].stageIndex`, `.parentIds`, `.householdId`, `.death` | `lifecycle.state-matches-policy@1` |
| `invariant-violated` | the same paths | `lifecycle.state-matches-policy@1` |
| `invariant-violated` | `state.entities[i]` (a dead entity changed) | `object.lifecycle@1` |
| `invariant-violated` | `events[i].payload.successorId` (names an entity) | `lifecycle.successor-distinct@1` |
| `reducer-failed` | `events[i]` (a birth onto a state that already has the child) | - |

The `lifecycle` section of the [evidence reports](evidence.md#evidence-report-files) holds
summaries and hashes of the `lifecycle-30-day` and `lifecycle-one-year` long runs.
`test/lifecycle-generations.test.ts` runs one line of descent past 128 cumulative births and resolves
the latest child's ancestry through the lineage. Trait inheritance and genetics are not simulated.

[word-budget]: # (343)
