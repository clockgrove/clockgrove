# Plots

A plot is an owned [ecology](ecology.md) plant. Its owner may water and harvest it and grant those
uses to other actors.

## Policy and state

Optional `WorldBehaviorPolicy.plots` is `{schemaVersion: 1, wetnessPerWaterUnit, entries}`:

| Field | Contract |
| --- | --- |
| `wetnessPerWaterUnit` | positive safe integer: plant wetness added per water unit |
| `entries` | at most 64 `{id, name, plantId, ownerActorId}` |
| `id`, `name` | at most 512 characters; ids unique |
| `plantId` | a declared ecology plant, unique across plots |
| `ownerActorId` | an actor (an entity with needs), or a dead one lifecycle compaction moved to `lineage` |

`WorldState.plots` is present exactly when the policy has plots: one `{plotId, grants}` per plot in
policy order, starting with no grants. `grants` holds at most 64 `{actorId, uses}`, sorted by actor
id, never the owner. `uses` is a nonempty, sorted, duplicate-free list of `harvest` and `water`.

- `validatePlots(value, ecology)` and `validatePlotState` throw at `policy.plots...` or
  `state.plots...`.
- `plotDisagreement(policy, state)` names the first differing path. The kernel checks it before
  and after every command (`plots.state-matches-policy@1`, `plots.journaled@1`).
- `initialPlots(policy)` is the genesis state; `plotAllows(policy, state, plotId, actorId, use)`
  answers one permission.

## Commands and events

All are version-1 actor commands. The effective actor must equal `payload.actorId`, an active actor
that is not walking.

| Command | Payload | Journals |
| --- | --- | --- |
| `plot.grant` | `{plotId, actorId, granteeActorId, uses}` | `plot.granted@1` with the same fields, `uses` sorted |
| `plot.water` | `{plotId, actorId, fromObjectId, quantity}` | `growth.integrated@1` when unsettled, then `plot.watered@1` |
| `plot.harvest` | `{plotId, actorId, toObjectId, quantity}` | the ordinary `resource.transferred@1` from the plant |

- Only the owner grants. A grant replaces the grantee's uses; empty `uses` revokes them.
- Watering and harvesting need the owner or a grant of that use. The actor must stand, uncontained,
  in the plant's space. The holder must be the actor or carried by it: water for watering, food for
  harvesting.
- `plot.watered@1` carries `{plotId, actorId, fromObjectId, plantId, quantity, wetness}`. The
  reducer debits the water and sets the plant's settled wetness to `wetness`: the old wetness plus
  `quantity × wetnessPerWaterUnit`, capped at 10000, the ceiling of the needs/wetness arithmetic.
  At the cap it clears `wetnessRemainder`, as the integrator does at saturation.
  Conservation counts the water as a checked removal.
- A harvest keeps the transfer rules: availability, headroom and the perishable single batch.
- Any `resource.transfer` or `object.give` out of a plot's plant is refused unless the effective
  actor is the owner or granted `harvest`. A declared process never is.

## Refusals

Refusals are returned `precondition-failed` values with a distinct check:

| Check | Path | Meaning |
| --- | --- | --- |
| `plot.plot@1` | `payload.plotId` | no such plot, or its plant is gone or inactive |
| `plot.actor@1` | `payload.actorId`, `attribution.effectiveActorId`, `payload.granteeActorId` | not an eligible actor |
| `plot.owner@1` | `payload.actorId` | only the owner may grant |
| `plot.permission@1` | `uses.water` or `uses.harvest` | the owner has not allowed this use |
| `plot.reach@1` | `payload.actorId` | not in the plot's space |
| `plot.holder@1` | `payload.fromObjectId`, `payload.toObjectId` | not the actor's own holder of that kind, or a full perishable |
| `plot.quantity@1` | `payload.quantity` | not enough water or food, or no headroom |

`describePlotRefusal(policy, context, refusal)` turns a `plot.*` refusal into one English sentence
naming the plot, its owner and what is missing, for example "Plot Hazel Row belongs to actor.x, who
has not allowed you to harvest it." `context` is the command payload: its `plotId`, or a
transfer's `fromObjectId`. Other refusals give `undefined`.
