# Graded surface state

The kernel executes the pack-declared surface model of
[domain surfaces](../../domain/docs/surfaces.md): actors mark zones, zones heal in closed form, and
the owner's repair is journaled. A world whose policy declares no `surfaces` is unaffected.

[word-budget]: # (37)

## Commands

| Command | Payload | Journals |
| --- | --- | --- |
| `surface.interact@1` | `{schemaVersion: 1, actorId, zoneId, interactionId, intensity, point: {u, v}}` | one `surface.interacted` |
| `surface.repair@1` | `{schemaVersion: 1, zoneId, reason}` | one `surface.repaired` |

- Both run through the containment command path at the partition's current time, with the
  ordinary revision check and sealed attribution.
- `surface.interact` runs only as its actor: the effective actor must equal `actorId`, and the
  actor must be active and within reach (in the host object's space, or inside the host region).
- `surface.repair` records the stated `reason` and the amounts removed. The runtime's grants decide
  who may issue it (see [Owner repair and the why walk](#owner-repair-and-the-why-walk)).

Refusals are `precondition-failed` (version 1) and change nothing:

| Check | Path and condition |
| --- | --- |
| `surface.zone@1` | `payload.zoneId`: no surfaces declared, undeclared zone, or host object gone or retired |
| `surface.interaction@1` | `payload.interactionId`: undeclared, or an effect names a channel the zone lacks |
| `surface.actor@1` | `payload.actorId`: unknown or inactive, or not the effective actor |
| `surface.reach@1` | `payload.actorId`: cannot reach the zone |

Malformed payloads are `invalid-input` at `payload.<field>`. A pack exceeding its own budget is
refused before any command: `invalid-input` at `pack.pack.policy.surfaces.zones` (more than
`budgets.zones`) or `pack.pack.policy.surfaces.zones[i].markCapacity` (more than
`budgets.marksPerZone`), with `check: "surface.budget@1"`. A malformed declaration at the same path
has no check.

[word-budget]: # (235)

## Healing under the catch-up contract

- State stores, per zone channel, only the value, the remainder and when it last settled.
- A channel heals lazily: any command touching it settles it in closed form at its own instant.
- While [time](../../../docs/world-and-play.md#time) passes, the only events are band crossings. `world.advance` and time-passing moves
  treat the earliest due crossing as a barrier. It runs after the instant's physical causes and
  before declared processes, and journals one `surface.band-crossed` per crossing channel.
- A crossing group counts against `maxEvents` as a whole. An advance that cannot fit it stops
  before the instant; one whose whole budget cannot fit it is `invalid-input` at
  `payload.maxEvents`.
- One advance, a chain and many small steps journal identical events and reach the same state.

Rain and growth channels heal by closed-form clocks over the environment's cycles, so phase changes
journal no surface event. During a `world.weather.set` override, rain crossings use the held rain
until the next weather boundary. The `weather.changed` and the `weather.transitioned` ending the
hold carry the settled rain channels in an optional `surfaces` field. A crossing due exactly as a
hold ends is journaled under the held rain just before that `weather.transitioned`.

[word-budget]: # (198)

## Wear by movement

Every `movement.region-entered` the kernel journals passes one funnel. `planSurfaceTraffic` gives
what the entry does to the region's `traffic` zones at that instant, attached as the event's
`surfaces` field. A walk wears a path, or tracks mud into the next region, with no event per step.

[word-budget]: # (49)

## Notices

The same funnel calls `planSurfaceNotices` on the state before the entry's traffic applies. A
non-empty result is attached as an optional `notices` field. A zone's band signals to the
modalities the band and the observer's archetype share: a scratched post by sight, a muddy yard by
smell. A zone on an object is noticed only while that object stands in the region, in the
observer's space and not inside a container. Below the signalling band, no notice is attached.

[word-budget]: # (81)

## Carried matter on death

When an actor dies holding carried matter, one `surface.carried-drained` with `cause: "died"`
follows its `lifecycle.died` at the same instant and removes all its rows. A retired actor keeps
its rows. The drain counts in the death's lifecycle group under `maxEvents`, including rows the
actor picks up through traffic just before dying.

[word-budget]: # (56)

## Invariants

- `surface.state-matches-policy@1` (precondition and post-state invariant of every command) reports
  the first `state.surfaces...` path that disagrees with the policy (`surfaceDisagreement` in the
  domain), including a due but unjournaled crossing.
- `surface.journaled@1` replays every `surface.*` event a command emits:
  - each interaction and repair equals its plan; each crossing is due with the planned payload;
  - each `movement.region-entered` carries exactly the planned traffic and notices, or none;
  - each `weather.changed` or `weather.transitioned` carries exactly the planned rain settlement,
    or none;
  - a drain removes exactly the actor's rows and follows its death at the same instant, and every
    such death is followed by its drain.

  A forged, missing or reordered surface effect is `invariant-violated` at `events[i]`.

Replaying the journal through `reduceWorldEvent` reproduces surface state exactly
(`packages/kernel/test/surface.journey.test.ts`).

[word-budget]: # (127)

## Owner repair and the why walk

- The owner repairs a zone with `surface.repair@1` on the ordinary world-command route
  (`POST /v1/runtime/commands`).
- It needs the grant `runtime:world-repair` (`worldCommandGrant` in
  `apps/runtime/src/world-commands.ts`). `runtime:world-command` alone does not allow it, so a
  member or MCP persona cannot erase what was done to a zone.
- A member without the grant is refused and nothing changes.
- The `reason` is the journaled cause; the owner's principal is in the sealed attribution.

`POST /v1/runtime/flashback/marks` lists a zone's moments newest first: each interaction (actor,
time, whether it left a mark), traffic entry, band crossing and repair, with event id and partition
sequence. Each moment opens a flashback, a replay of that moment from the journal
([observation protocol](../../../docs/protocols/living-yard-observation.md#flashback-marks)). The
flashback tells a surface moment in a fixed sentence:

- `<actor> <interaction> on <zone>, leaving a mark.`
- `<zone> was repaired (<reason>), removing <amount> <channel>.`
- `<zone>'s <channel> moved into <band>.` (or `left every band.`)

`apps/runtime/test/surface-remembers.journey.postgres.test.ts` covers this path end to end.

[word-budget]: # (267)
