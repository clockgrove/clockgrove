# Lifecycle policy and state

`WorldBehaviorPolicy.lifecycle` is an optional `LifecyclePolicy` that requires `wellbeing`.
Durations are bigints. An actor follows a `LifecycleKind`:

| Field | Contract |
| --- | --- |
| `stages` | 2 to 16 `{name, startsAtAgeMs}`; first start `0n`, strictly increasing, unique names |
| `lifespanMs` | above the last stage start, at most 2^53 |
| `deathHealth` | integer 0 to 10000, below `wellbeing.criticalHealth` |
| `reproduction` | `fertileStages`, `conceptionIntervalMs`, `conceptionChance` (basis points), `coParent` (`"required"` or `"none"`), `gestationMs`, `gestationMilestones` (strictly between 0 and `gestationMs`), `cooldownMs`, `maxPopulation` (1 to 12,800) |
| `seasonal` (optional) | `schemaVersion` 1, `yearLengthMs`, `seasons` starting at `0n`, `conceptionSeasons` |
| `successorRule` | `null` or a name |

The policy is `{schemaVersion: 2, kinds}`, the only version admitted (`LIFECYCLE_POLICY_VERSION`;
any other is refused at `policy.lifecycle.schemaVersion`): 1 to 16 kinds, each a `LifecycleKind`
plus `archetypes`, a nonempty list of unique pinned archetype ids (`id@version`, the
`WorldEntity.archetypeId`). No archetype is in two kinds. An actor whose archetype is in no kind
keeps an entry frozen at stage 0: it never ages, dies by lifecycle, gestates or conceives.

[word-budget]: # (182)

## State

`WorldState.lifecycle` is present exactly when the policy has lifecycle. It is `{households,
entries}`, one entry per needs actor sorted by object id: `{objectId, householdId, parentIds,
generation, bornAt, stageIndex, conceptions, lastBirthAt, gestation, death}`.
`decodeWorldScenario` sorts entries and households. Each list holds up to 12,800 records.

The optional `lineage` holds the dead that left the counted state: 1 to `LIFECYCLE_MAX_LINEAGE`
(102,400) entries sorted by object id, each with its `archetypeId` and `death` and no `gestation`.
Only births create it, so the scenario decoder does not accept it.

[word-budget]: # (80)

## Functions

| Function | Returns |
| --- | --- |
| `validateLifecyclePolicy(value, wellbeing, path?)`, `validateLifecycleState(value, path?)` | throw `LifecycleValidationError` at `policy.lifecycle...` or `state.lifecycle...` |
| `lifecycleForKind(policy, archetypeId)` | the kind an archetype follows, or `undefined` |
| `lifecycleDisagreement(policy, state)` | the first disagreeing path: presence, actors one-for-one, stage index, parents, household, death against Lifecycle status |
| `deriveLifecycleStage(kind, bornAt, atTime)`, `deriveLifecycleSeason` | the stage index (or season) [reached](../../../docs/world-and-play.md#time) at `atTime` |
| `resolveLifecycleLinks(state, objectId)` | the object's entry, parent entries and household members, living or dead, and its entity while it has one; a parent the lineage dropped is `{ objectId, status: "evicted" }` |
| `findLifecycleLife(lifecycle, objectId)` | the entry from `entries` or the lineage |
| `removableLifecycleDead(state)` | the dead (death record, status `dead`) named nowhere else in the state but their own entity, wellbeing entry and lifecycle record |
| `moveDeadToLineage(state)` | moves those dead from `entities`, wellbeing and `entries` into the lineage, then drops the earliest lineage dead that no entry names as parent or co-parent until it fits |

[word-budget]: # (176)

## Events

`reduceWorldEvent` applies six version-1 events; the kernel emits them.

| Event | Payload | Effect |
| --- | --- | --- |
| `lifecycle.conceived` | `{objectId, coParentId, childId, dueAt}` | starts a gestation |
| `lifecycle.gestation-milestone` | `{objectId, childId, milestoneIndex, milestoneName}` | advances it |
| `lifecycle.born` | `{childId, gestatingParentId, coParentId}` | runs `moveDeadToLineage` when the record or entities hold 128 or more; adds the child entity (with the gestating parent's archetype), wellbeing entry and lifecycle entry; clears the gestation |
| `lifecycle.stage-changed` | `{objectId, stageIndex, stageName}` | sets the stage |
| `lifecycle.died` | `{objectId, cause, health, lost?}` | empties a [group](amounts.md#acts) of the `lost` units, sets Lifecycle status `dead`, records the death, clears any gestation |
| `lifecycle.successor-intended` | `{objectId, successorId, rule}` | nothing |

[word-budget]: # (172)
