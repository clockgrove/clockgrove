# Plots

A plot is an [ecology](ecology.md) plant. An owned plot's owner, an actor, may water, harvest,
clear and plant it and grant those uses to other actors. A pack may have it do so as a day of
[work](work.md). An open plot has no owner: visitors farm it
([open plots and visitors](#open-plots-and-visitors)).

## Policy and state

Optional `WorldBehaviorPolicy.plots` is
`{schemaVersion: 1, wetnessPerWaterUnit, entries, water?, claims?}`:

| Field | Contract |
| --- | --- |
| `wetnessPerWaterUnit` | positive safe integer: plant wetness added per water unit |
| `entries` | at most 64 `{id, name, plantId, ownerActorId}` or open `{id, name, plantId, waterObjectId, foodObjectId}` |
| `id`, `name` | at most 512 characters; ids unique |
| `plantId` | a declared ecology plant, unique across plots |
| `ownerActorId` | an actor (an entity with needs) at genesis; later it may die and leave the state |
| `waterObjectId`, `foodObjectId` | open plots only, and then both: the plot's can and basket |
| `seedsPerFood` | optional positive safe integer: seed a harvest adds to the plot's store per food unit |
| `seeds` | optional positive safe integer: the plot's seed store at genesis |
| `water` | optional `{reach, sources, vessels}`: see [drawing water](#drawing-water) |
| `claims` | optional: what becomes of a given-up crop and when an untended claim lapses ([claims](claims.md)) |

`WorldState.plots` is present exactly when the policy has plots: one `{plotId, grants}` per plot in
policy order, starting with no grants. `grants` holds at most 64 `{actorId, uses}`, sorted by actor
id, never the owner. `uses` is a nonempty, sorted, duplicate-free list of `clear`, `harvest`,
`plant` and `water`. An entry may add `seeds`, the plot's seed store (absent when empty; genesis
copies the policy's `seeds`), `fallow: true` once cleared and until planted again,
`vacated: true` on an owned plot whose owner's claim ended, and `holderActorId`, the actor that has
claimed it since. That actor then has every right of an owner below.

`lastCropAct` records `{actorId, act}` when a resident last watered, harvested, cleared or
planted the crop. Visitor crop work or a crop restart removes it. Filling, granting leave and
claim expiry with a standing crop preserve it, independently of lapse rules.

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
| `plot.harvest` | `{plotId, actorId, toObjectId, quantity}` | `resource.transferred@1` from the plant with its `plotId`, then `plot.seeds-gathered@1` when the plot declares `seedsPerFood` |
| `plot.clear` | `{plotId, actorId}` | `growth.integrated@1` when unsettled, then `plot.cleared@1` |
| `plot.plant` | `{plotId, actorId}` | `growth.integrated@1` when unsettled, then `plot.planted@1` |
| `plot.claim` | `{plotId, actorId}` | `plot.claimed@1` |
| `plot.release` | `{plotId, actorId}` | `growth.integrated@1` when a crop restarts unsettled, then `plot.released@1` |
| `water.draw` | `{actorId, sourceObjectId, vesselObjectId}` | the ordinary `resource.transferred@1` from the source to the vessel |

- An actor claims a plot nobody holds, standing in its plant's space, and holds one at a time. A
  holder gives a plot up from anywhere; its grants end with the claim.
- `claim.tended@1` follows a claim, grant, watering, harvest, clearing or planting that the pack
  counts as tending.
- Only the owner grants. A grant replaces the grantee's uses; empty `uses` revokes them.
- Watering, harvesting, clearing and planting need the owner or a grant of that use. The actor must
  stand, uncontained, in the plant's space. The holder must be the actor or carried by it: water for watering, food for
  harvesting.
- `plot.watered@1` carries `{plotId, actorId, fromObjectId, plantId, quantity, wetness}`. The
  reducer debits the water and sets the plant's settled wetness to `wetness`: the old wetness plus
  `quantity × wetnessPerWaterUnit`, capped at 10000, the ceiling of the needs/wetness arithmetic.
  At the cap it clears `wetnessRemainder`, as the integrator does at saturation.
  Conservation counts the water as a checked removal.
- A harvest keeps the transfer rules: availability, headroom and the perishable single batch.
  `plot.seeds-gathered@1` carries `{plotId, actorId, plantId, quantity}`, the harvested food times
  `seedsPerFood`; its reducer adds it to the plot's store. Seed is never a resource kind: it lives
  only in the store, so the genesis stock, gathered seed and planting are its only causes.
- Clearing needs a planted plot (not `fallow`) whose crop is spent: its plant holds no food and has
  no yielding stage after its settled stage, so a spoiled or fully picked crop. `plot.cleared@1`
  carries `{plotId, actorId, plantId}` and marks the plot `fallow`.
- Planting needs a `fallow` plot with seed in its store. `plot.planted@1` carries
  `{plotId, actorId, plantId}`; its reducer takes one seed, removes `fallow` and restarts the
  settled plant at its first stage with no growing time. Its later food is that stage's yield.
  A fallow plant keeps its growth bookkeeping and has no yield left to give.
- Any `resource.transfer` or `object.give` out of a plot's plant is refused unless the effective
  actor is the owner or granted `harvest`. A declared process never is. One into a plot's plant is
  always refused (`plot.crop@1`): only its crop's growth puts food there, so harvested seed is
  always grown.
- Harvesting a `fallow` plot is refused (`plot.fallow@1`), and so is a harvest whose gathered seed
  would take the store past the largest safe integer (`plot.quantity@1`).

An AI grower proposes these through its Talk when the pack's actor-command policy lists them
([capabilities](../../../docs/protocols/capabilities.md)). Its scene then names each plot it owns or
helps on with the crop's state and seed, what it carries, and the water sources, each only when it
perceives that crop, thing or source in the scene.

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
| `plot.quantity@1` | `payload.quantity` | not enough water or food, or no headroom (in the holder or the seed store) |
| `plot.spent@1` | `payload.plotId` | clearing a crop that still holds food or has yield to come |
| `plot.fallow@1` | `payload.plotId` | clearing or harvesting a plot already clear |
| `plot.occupied@1` | `payload.plotId` | planting a plot that has a crop |
| `plot.seed@1` | `payload.plotId` | planting with an empty seed store |
| `plot.crop@1` | `payload.toObjectId` | a transfer or give into a plot's plant |
| `plot.held@1` | `payload.plotId` | claiming a plot that has a holder |
| `plot.holding@1` | `payload.actorId` | claiming a second plot |
| `plot.release@1` | `payload.actorId` | giving up a plot the actor does not hold |

`describePlotRefusal(policy, context, refusal, state?)` turns a `plot.*` refusal into one English sentence
naming the plot, its owner and what is missing, for example "Plot Hazel Row belongs to actor.x, who
has not allowed you to harvest it." `context` is the command payload: its `plotId`, or a
transfer's `fromObjectId`. Other refusals give `undefined`. A live world records a refused `plot.*`
or `water.draw` command's sentence as the refusal's `reason` (`describeTendingRefusal`), and a
Talk's command summary says it, cut to 256 octets.

## Drawing water

`policy.plots.water` is `{reach, sources, vessels}`: `reach`, a positive safe integer in spatial
units; `sources`, at most 64 unique object ids (wells, barrels); `vessels`, at most 64
`{objectId, capacity}` with unique ids, none a source. At genesis each source and vessel is a water
holder that is not an actor (`plotOwnerDisagreement`).

`water.draw` moves `min(source quantity, capacity − vessel quantity)` water from the source to the
vessel as one `resource.transferred@1`, so the source goes down by what the vessel gains. A vessel
that is also an ecology water holder draws to the lower of its two capacities. Capacity limits only
the draw; other water may still reach the vessel. Checks, in order:

| Check | Path | Meaning |
| --- | --- | --- |
| `water.source@1` | `payload.sourceObjectId` | not a declared source, inactive or not water |
| `water.actor@1` | `payload.actorId`, `attribution.effectiveActorId` | not an active, unmoving actor acting for itself |
| `water.vessel@1` | `payload.vesselObjectId` | not a declared vessel the actor carries |
| `water.reach@1` | `payload.actorId` | contained, in another space or frame, or farther than `reach` (floor distance) |
| `water.empty@1` | `payload.sourceObjectId` | the source holds no water |
| `water.full@1` | `payload.vesselObjectId` | the vessel is at or over its (lower) capacity |

`describeWaterRefusal(payload, refusal)` gives one English sentence for each, for example
"wick.barrel-lane is empty."; other refusals give `undefined`.

## Open plots and visitors

An entry without `ownerActorId` is open. It must name `waterObjectId` and `foodObjectId`; an owned
entry must name neither. No two plots share a plant, can or basket. At genesis each holder is an
entity holding `water` or `food`, in the plant's space, not an actor and not carried by one
(`openPlotHolderInPlace`, checked by `plotOwnerDisagreement`).

An open plot's state entry may add `holderPersonaId`, the visitor persona that claimed it, and
`helpers`: at most 64 `{personaId, uses}`, sorted by persona id, never the holder. `helpers` is
absent when empty and needs a holder. Owned plots carry neither. An open plot's `grants` are the
growers its holder has asked to help, and also need a holder (`plotDisagreement`). Genesis has none.

An actor may claim an open plot no visitor holds, and then holds it as it would its own; until then
`plot.grant` is refused `plot.owner@1` and the rest `plot.permission@1`. A grower a visitor holding
the plot has asked to help waters, harvests, clears and plants by the ordinary commands, from the
plot's own can and into the plot's own basket (`plot.holder@1` otherwise); any other is refused
`plot.permission@1`. A visitor never acts through an actor.

### Deciding

The kernel's `decideVisitorPlot(policy, state, {personaId, spaceId}, action)` returns
`{ok: true, fact, state}` or `{ok: false, code, reason}`. It reads no clock or random stream.

| Action | Fact |
| --- | --- |
| `{kind: "plot-claim", plotId}` | `{action: "plot-claim", personaId, plotId}` |
| `{kind: "plot-release", plotId}` | `{action: "plot-release", personaId, plotId, plantId, standing, growth, offersStand}` |
| `{kind: "plot-allow", plotId, personaId, uses}` | `{action: "plot-allow", personaId, plotId, helperPersonaId, uses}`, or `helperActorId` for a grower |
| `{kind: "plot-water", plotId, quantity}` | `{action: "plot-water", personaId, plotId, plantId, fromObjectId, quantity, wetness, growth}` |
| `{kind: "plot-harvest", plotId, quantity}` | `{action: "plot-harvest", personaId, plotId, plantId, toObjectId, quantity, seeds?}` |
| `{kind: "plot-clear", plotId}` | `{action: "plot-clear", personaId, plotId, plantId, growth}` |
| `{kind: "plot-plant", plotId}` | `{action: "plot-plant", personaId, plotId, plantId, growth}` |
| `{kind: "plot-fill", plotId, sourceObjectId}` | `{action: "plot-fill", personaId, plotId, fromObjectId, toObjectId, quantity}` |

- A persona holds at most one plot. Claiming needs the visitor where the plant grows; releasing does
  not. A release ends its helpers, growers among them, and each open offer of its can's or basket's goods
  [lapses](trades.md#when-an-offer-lapses) next. A lapse does the same. `offersStand: true` says so; in
  older journals without it, the claim's end itself drops its holder's offers of food or water. `standing` says what became of the crop. A vacated owned plot is for actors to claim: it has no can or basket.
- A fact that tends the claim also carries its `term` ([claims](claims.md)).
- Only the holder allows. `uses` is sorted and deduplicated; empty `uses` revokes. `personaId` may be
  the actor id of a grower in the plant's space, which agrees only to uses in its
  [`helps`](work.md#policy).
- The holder may water, harvest, clear and plant. A helper may do what its `uses` allow; `water`
  also allows filling the can. Both must stand in the plant's space.
- Watering takes from the plot's can and settles as `plot.water` does. `growth` is the
  `growth.integrated@1` payload at `state.simulationTime`, or null when already settled.
- Harvesting moves food from the plant to the plot's basket under the `plot.harvest` transfer
  rules. `seeds` is the seed it adds to the plot's store, the quantity times `seedsPerFood`; it is
  absent when the plot yields none. A `fallow` plot has nothing to harvest.
- Watering, harvesting and filling first check again that the can or basket is in place, as at genesis.
- Clearing needs a spent crop and planting a `fallow` plot with seed in its store, exactly as
  `plot.clear` and `plot.plant` do. Growth [settles](../../../docs/world-and-play.md#time) to `state.simulationTime` first (`growth`, as for
  watering).
- Filling moves `min(source quantity, capacity − can quantity)` from a declared source to the plot's
  can, a declared vessel, as `water.draw` does. A visitor has a place but no position in it, so
  beside a source means in its space; `reach` bounds actors only.

### Applying

`applyVisitorPlotFact(state, fact)` replays a fact without policy. Water runs the
`growth.integrated` and `plot.watered` reducers; harvest runs `resource.transferred`, then
`plot.seeds-gathered` for its `seeds`; filling runs `resource.transferred`; clearing and planting run
`growth.integrated`, then `plot.cleared` or `plot.planted`.
Revision and simulation time are unchanged. A fact that cannot apply throws
`DomainValidationError` at `fact...`.

### Visitor refusals

| Code | Meaning |
| --- | --- |
| `unknown-plot` | no such plot, or its plant is gone or inactive |
| `not-open` | the plot is a grower's |
| `held` | the plot already has a holder |
| `has-plot` | the visitor already holds a plot |
| `not-here` | the visitor is not where the plant grows |
| `not-holder` | only the holder may allow or release |
| `invalid-helper` | the helper is the holder, not a valid persona id, or a grower who does not live there |
| `unwilling` | the grower does not help with one of these uses |
| `invalid-uses` | a use other than `clear`, `harvest`, `plant` or `water` |
| `helpers-full` | the plot already has 64 helpers, growers included |
| `not-allowed` | no holder yet, or the holder has not allowed this use |
| `invalid-quantity` | not a positive safe integer |
| `short` | the can or the plant holds less than asked |
| `full` | the basket or seed store cannot take the harvest, or the can is full |
| `misplaced` | the can or basket has left the plant's space or is carried by an actor |
| `growing` | clearing a crop that still holds food or has a yielding stage to come |
| `fallow` | clearing or harvesting a plot already clear |
| `occupied` | planting a plot that has a crop |
| `no-seed` | planting with an empty seed store |
| `not-source` | not a declared source, inactive or not water |
| `not-vessel` | the plot's can is not a declared vessel |
| `too-far` | the source is in another space or contained |
| `empty` | the source holds no water |
