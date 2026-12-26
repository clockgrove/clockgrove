# Claims

A claim is a hold on a place: an [open or owned plot](plots.md), a claimable space or a room built on
a lot ([commons](commons.md)), or on a [thing](ownership.md). Its holder gives it up by an act. Under a pack's lapse rule it also
ends when nobody tends it in time. Either way the place is open to the next claimant.

## The pack's rule

`policy.plots.claims`, `policy.ownership.claims` and the visitor policy's `commons.claims` are optional
`ClaimRule`s:

| Field | Contract |
| --- | --- |
| `standing` | what becomes of what stood there: plots `stays` or `restarts`, commons `stays` or `clears`, things `stays` |
| `lapse` | optional `{afterMs, warnMs, tending}`; without it a claim ends only when given up |
| `lapse.afterMs` | world milliseconds an untended claim lasts |
| `lapse.warnMs` | how long before the lapse the holder is told; less than `afterMs` |
| `lapse.tending` | nonempty, distinct acts that start the clock again |

Tending acts are `allow`, `clear`, `fill`, `harvest`, `plant` and `water` on a plot, by its holder or
anyone they allow, and `access`, `build`, `describe`, `keep`, `make` and `share` in a commons space, by
any of its owners. A thing's owner tends it by `keep`. Claiming always starts the clock, and a part divided from a claimed thing is on the same one. No rule means `stays` and no lapse.

- `restarts`: the plant is settled, its food is removed as a recorded loss, and it grows again from its
  first stage. The can, basket and seed store keep what they hold. A dead or missing plant stays as is.
- `clears`: a built room goes and its lot is free; things made in it move to the space it was entered
  from. A room stays while another is entered through it or an entity lies in it.
- `stays`: a room keeps its text and exits, opens to everyone, and any builder there may claim it.

## State

`WorldState.claims` lists the claims under a lapse rule, sorted by place and id and absent when there
are none: `{place: "plot" | "space" | "thing", id, tendedAt, tendedBy, act, warnAt, deadline, standing}`. An act
that tends records its `term {afterMs, warnMs, standing}`, so replay needs no policy, and a changed
rule reaches a claim at its next tending. A world older than its pack's rule starts a claim's clock
at the next act that tends it.

An owned plot's declared owner holds it from genesis under the same rule. Once their claim ends, the
plot's state entry is `vacated`, and `holderActorId` names an actor that claims it
(`plotHolder(policy, state, plotId)`).

## Events

| Event | Payload |
| --- | --- |
| `plot.claimed@1` | `{plotId, actorId, objectId}`, `objectId` the plot's plant |
| `plot.released@1` | `{plotId, actorId, objectId, standing, lost?}` |
| `claim.tended@1` | `{plotId, actorId, act, afterMs, warnMs, standing}`, after the actor's act |
| `claim.lapsed@1` | `{place, holders, tendedAt, tendedBy, act, standing}` with `plotId`, `objectId`, `lost?` and `offersStand?` ([plots](plots.md#open-plots-and-visitors)), or `spaceId`, or a thing's `objectId` |

The kernel fires `claim.lapsed` when world time reaches `deadline`, and a live world wakes for it. Its
payload is its cause: who held the place, and when, how and by whom it was last tended. Visitors'
own acts are recorded `visitor.commons` facts instead.

Whoever is there perceives a lapse: residents under the world's perception policy, and visitors in the
space who can see. The holder's account warns them from `warnAt`: a visitor's `shared_plot` report or
`shared_look` `claims`, and a resident's scene in its Talk.
