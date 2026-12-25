# Graded surface state

A world can remember what its actors do to it: a scratch on a post, mud on a step, a worn patch of
ground. `src/surface.ts` holds the pack-declared model, its validation, the closed-form healing
math, the pure planners the kernel calls and the event reducer. Commands, refusals, the advance
barrier and invariants are in [kernel surfaces](../../kernel/docs/surfaces.md).

Only material state is stored: state an actor could notice later or a human could ask about. A
renderer's derived look and ephemeral reactions are never stored. The model names no species or
world. The client turns state into a look from the facts the scene projects
([surface state in the scene](../../../docs/protocols/world-presentation.md#surface-state-in-the-scene)).
Owner repair and the "why" walk are the runtime's
([kernel surfaces](../../kernel/docs/surfaces.md#owner-repair-and-the-why-walk)).

[word-budget]: # (123)

## Policy: `policy.surfaces`

`WorldBehaviorPolicy.surfaces` is optional. `state.surfaces` is present exactly when it is.
`validateSurfacePolicy` checks the record exactly; every failure is an `EnvironmentValidationError`
at `policy.surfaces...`.

| Field | Contract |
| --- | --- |
| `schemaVersion` | `1` |
| `budgets` | `{zones, marksPerZone}`: `zones` 1–256, `marksPerZone` 0–32 |
| `channels` | at most 16 `{id, max, carried, bands, recovery}` |
| `zones` | at most 256, and at most `budgets.zones`: `{id, host, channels, markCapacity, traffic?}` |
| `interactions` | at most 64 `{id, effects, leavesMark}` |
| `senses` (optional) | at most 64 `{archetypeId, modalities}` ([Senses and notices](#senses-and-notices)) |

**Channels.** `id` is unique, 1–512 characters, no outer whitespace. `max` is 1 to 1,000,000; the
value is always an integer in `[0, max]`. `bands` holds 1–16 named ranges `{name, min, max, senses?}`
with `0 <= min <= max <= channel.max` and unique names. Bands may overlap and leave gaps.
`surfaceBands` gives every band containing a value, in declaration order. `carried: true` marks
matter that moves, such as mud: `add` cannot raise it; only `pickup` and `deposit` move it.

**Recovery** is how a channel heals on its own:

| Driver | Record | Heals |
| --- | --- | --- |
| `none` | `{driver}` | never |
| `time` | `{driver, amount, periodMs}` | by `amount` every `periodMs` |
| `rain` | `{driver, amount, periodMs}` | by `amount` every `periodMs` of full rain, scaled by the segment's `rainIntensity` (basis points); `periodMs` at most 900,719,925,474 |
| `growth` | `{driver, amount, periodMs, lightBands}` | by `amount` every `periodMs` spent in a day phase whose light band is listed (1–64 unique names) |

`amount` is a positive safe integer. `periodMs` is a positive bigint, at most 2^53 unless stated. A
`rain` or `growth` channel needs the policy's [environment](environment.md), else it is refused at
`policy.surfaces.channels[i].recovery.driver`. Each `growth` light band must be some phase's
`lightBand`, else it is refused at `...recovery.lightBands[k]`.

**Zones.** A zone's `host` is `{kind: "object", objectId}` or `{kind: "region", regionId}`. It lists
1–16 distinct declared channels, each with an `initial` value in `[0, channel.max]`, and a
`markCapacity` of 0 to 32. A region zone may name `traffic`: an interaction, with effects only on
the zone's own channels, applied to every object entering the region
([Wear by movement](#wear-by-movement)).

**Interactions.** `id` is unique. `effects` holds 1–8 `{channel, kind, amount}`, `amount` 1 to
1,000,000. `kind` is `add` on an ordinary channel and `pickup` or `deposit` on a carried one.
`leavesMark` says whether it pushes a mark.

**Budgets.** More zones than `budgets.zones`, or a `markCapacity` above `budgets.marksPerZone`, is
refused with check `surface.budget@1` (message `surface budget exceeded (surface.budget@1)`) at
`policy.surfaces.zones` or `policy.surfaces.zones[i].markCapacity`. A malformed declaration at those
paths carries no `check`. The pack SDK reports the budget case as `SURFACE_BUDGET_EXCEEDED`
([SDK refusal codes](../../world-pack-sdk/docs/refusal-codes.md)). Nothing is dropped. The engine
ceilings (`MAX_SURFACE_ZONES`, `MAX_SURFACE_CHANNELS`, `MAX_SURFACE_BANDS`,
`MAX_SURFACE_INTERACTIONS`, `MAX_SURFACE_MARKS`, `MAX_SURFACE_EFFECTS`) bound per-instant work.

[word-budget]: # (474)

## State: `state.surfaces`

`{zones, carried}`, checked by `validateSurfaceState` at `state.surfaces...`:

- `zones[i]` is `{zoneId, channels, marks}`, one per declared zone, in order.
- A channel entry is `{channel, value, remainder, settledAt}`: the value at `settledAt` and the
  bigint recovery progress past it. Bands are derived, never stored.
- `marks` is the zone's ring of recent marks, oldest first, at most `markCapacity`: `{actorId,
  interactionId, at, intensity, point: {u, v}}`, `intensity` 1–10,000, `u` and `v` 0–10,000.
- `carried` holds one `{objectId, channel, amount}` per actor and carried channel with a positive
  amount, sorted by object id then channel.

State size depends only on the declarations and the actors holding matter; it never grows with
time. `initialSurfaceState(policy, epoch)` builds genesis state: initial values settled at the
epoch, no marks, nothing carried. Simulator genesis seeds it when the policy declares surfaces.

[word-budget]: # (137)

## Closed-form healing

Each driver is a [clock](../../../docs/world-and-play.md#time): a cumulative weight `F(t)` over `[0, t)` and a divisor `D`.

| Driver | `F(t)` | `D` |
| --- | --- | --- |
| `time` | `t` | `periodMs` |
| `rain` | `rainIntensity` integrated over the weather segments | `periodMs × 10000` |
| `growth` | milliseconds in a listed light band over the day phases | `periodMs` |

Both environment cycles start at 0 and repeat, so `F` is closed-form: whole cycles plus a walk of at
most 64 segments. No phase event settles a channel.

**Held rain.** Rain heals under `state.weather.rainIntensity`, which a `world.weather.set` override
holds until the next weather boundary. `surfaceRainHold(state, environment?)` returns
`{rainIntensity, until}` while that intensity differs from the segment's (`until` is
`nextWeatherBoundary`), else nothing. Under a hold, `F` has slope `rainIntensity` before `until`.
Every rain channel with a value settles where a hold begins or ends. A rain-changing
`weather.changed`, and the `weather.transitioned` that ends a hold, carry an optional `surfaces`
field of `{zoneId, channel, value, remainder}` rows settled under the rain in force before it
(`planSurfaceRainSettlement`). `reduceWorldEvent` applies them through `reduceSurfaceRainSettlement`
and sets `settledAt` to the event time. Exposure and water collection read the same held intensity.

`surfaceValueAt(channel, entry, at, environment?, hold?)` evaluates lazily: `total = (F(at) -
F(settledAt)) × amount + remainder`. The value falls by `total / D`, never below zero; the remainder
becomes `total % D`, or zero once the value is zero. Settling midway gives the same result as one
evaluation. A `rain` or `growth` channel evaluated without an environment throws.

- `nextSurfaceCrossing(channel, entry, environment?, hold?)` is the first instant the band set
  changes as the channel heals, or `null` if it never will.
- `dueSurfaceCrossings(policy, state, environment?, hold?)` is the earliest such instant over all
  zones, with the channels crossing then.
- `planSurfaceCrossing` settles one channel then and returns the `surface.band-crossed` payload.

Only those crossings are journaled as time passes; there are no per-tick events. The planners below
take the same optional trailing `environment`.

[word-budget]: # (336)

## Interactions, marks and carried matter

`planSurfaceInteraction(policy, state, {actorId, zoneId, interactionId, intensity, point}, at)`
refuses:

| Check | Cause |
| --- | --- |
| `surface.zone@1` | undeclared zone |
| `surface.interaction@1` | undeclared interaction, or an effect on a channel the zone lacks |
| `surface.actor@1` | unknown actor |
| `surface.reach@1` | actor not in the host object's space, or not inside the host region |

Otherwise it settles every zone channel at `at` and applies each effect scaled by
`max(1, floor(amount * intensity / 10000))`:

- `add` raises the value, capped at `max`.
- `pickup` moves up to that amount from zone to actor, capped by what the zone holds.
- `deposit` moves up to that amount from actor to zone, capped by what the actor carries and the
  room below `max`.

Carried matter is moved, never copied. It drains only by declared recovery, owner repair or the
carrier's death (`surface.carried-drained`), each journaled. When the interaction `leavesMark` and
`markCapacity` is positive, a mark is pushed. When the ring is full, its oldest mark is `folded` out;
its effect stays in the channel level.

`planSurfaceRepair(policy, state, {zoneId, reason}, at)` settles the zone and returns the amount it
removes from each nonzero channel. The event resets every channel to zero and clears the marks.

[word-budget]: # (216)

## Wear by movement

`planSurfaceTraffic(policy, state, actorId, regionId, at, environment?)` returns what an object
entering `regionId` does to the region's `traffic` zones, in order: `SurfaceTrafficEntry` `{zoneId,
interactionId, channels, carried, mark, folded}`, as in `surface.interacted`. Intensity is 10000,
there is no reach check, and a mark lands at `{u: 5000, v: 5000}`. A later zone sees the carried
amounts an earlier one left, so mud picked up in a yard is deposited on the porch.

The entries ride on `movement.region-entered` as its optional `surfaces` field, present only when
nonempty. `reduceWorldEvent` applies them after the movement reducer through `reduceSurfaceTraffic`.

[word-budget]: # (97)

## Senses and notices

A band may declare `senses`: one or two unique modalities (`sight`, `smell`) it signals while the
value is in it. The policy's `senses` entries match an entity's `archetypeId` exactly. Without
them nothing is perceivable.

`planSurfaceNotices(policy, state, observerId, regionId, at, environment?)` returns `SurfaceNotice`
entries `{zoneId, signals, mark}` for an observer entering `regionId`. It returns none when the
policy has no `senses`, the world has no surface state, or the observer is not an entity or has no
entry. A candidate zone's host is `regionId`, or an active object other than the observer
that is in the observer's space, not inside a container, and posed inside that region. The region is
the range; there is no occlusion. For each candidate, in order, each channel is settled at `at`
under the held rain. Each band containing the value that declares `senses` gives one signal
`{channel, band, modality}`, using the first of its modalities the observer has. A zone with a
signal is a notice; its `mark` is the ring's last mark or `null`.

Notices ride on `movement.region-entered` as its optional `notices` field, present only when
nonempty and computed before the entry's traffic applies. The reducer ignores the field.

[word-budget]: # (199)

## Events and reducers

| Event (version 1) | Payload |
| --- | --- |
| `surface.interacted` | `{actorId, zoneId, interactionId, intensity, point, channels, carried, mark, folded}`: the zone's settled channels after the effects, the actor's new amount for each carried channel touched (0 removes the row), the pushed mark or `null`, the folded mark or `null` |
| `surface.band-crossed` | `{zoneId, channel, value, remainder, bands, previousBands}` |
| `surface.repaired` | `{zoneId, reason, removed: [{channel, amount}]}` |
| `surface.carried-drained` | `{actorId, removed: [{channel, amount}], cause: "died"}`: every carried row the actor held, in state order; the reducer removes them |

`reduceWorldEvent` routes these to `reduceSurfaceEvent`. A `surface.interacted` must list the zone's
channels in order and may fold only the oldest mark. `surfaceDisagreement(policy, state)` reports
the first path where state does not match policy: zone or channel order, a value above `max`, an
impossible remainder, a future settlement or mark, marks out of order or over capacity, a crossing
already due, or a carried row that is unsorted, on an uncarried channel, or held by an unknown or
dead actor.

[word-budget]: # (180)

## Commands

`surface.interact@1` `{schemaVersion: 1, actorId, zoneId, interactionId, intensity, point: {u, v}}`
and `surface.repair@1` `{schemaVersion: 1, zoneId, reason}` belong to the containment command family.
Identifiers are opaque ids; `intensity` and point coordinates use the ranges above. Scenarios decode
`policy.surfaces` and `initialState.surfaces` with bigints as decimal strings.

[word-budget]: # (228)
