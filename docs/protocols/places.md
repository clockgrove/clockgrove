# Places

A world is one place unless its pack divides it. Each place runs beside the others with its own
owner, order and record, so an act costs what its place costs, not what the world costs. People,
things, news, weather and the clock cross between places; nothing else does.

Code: `packages/domain/src/places.ts`, `packages/kernel/src/world/places.ts`,
`packages/application/src/world-command/place-message.ts`, `packages/application/src/reading-order.ts`,
`apps/runtime/src/place-messages.ts`. World time: [world and play](../world-and-play.md).

[word-budget]: # (62)

## Declaring them

The pack's `clockgrove.world-behavior-policy` may list `places`:

```json
"places": [
  { "placeId": "harbour", "spaces": ["quay", "customs-house"] },
  { "placeId": "island", "spaces": ["beach"] }
]
```

- Without the list, the world is one place.
- With it, every space is in exactly one place, and the first place begins with the space whose ID is least.
- Nothing may span two places at the start: a container and what is in it, a shelter, a portal, a
  structural relationship, a process, plot, exchange, encounter, surface or built structure. The build
  names what does. Nor may a pack fasten a way between two places, whose two sides would then disagree.
- Each place must pass the world's checks by itself. The limits on things and actors hold for each
  place; the seeded world as a whole must still be within one place's limits.

At birth each place becomes the partition of its first space, with its own stream, state, pending
work and random streams. After an [opening](kept-worlds.md), run as one world, the places divide it as it ended;
the build refuses an opening that ends with something spanning two. A place's owner is named from tenant, world, timeline and that space
([route names](runtime-world-commands.md#route-names-and-epochs)), so a request reaches it directly.

[word-budget]: # (169)

## Crossing

A character leaves by `character.go` into a room of another place, or an operator sends a thing with
`place.depart` (`objectId`, `toSpaceId`, `reason`; grant `runtime:world-move-object`). What it carries
and whoever it leads go too, each still as warm, wet or tired as it was, its lid open or shut as it stood, and what it has heard
that ended or closed one of its [stances](../../packages/kernel/docs/stances.md). A [search](../../packages/kernel/docs/pursuit.md) ends where it leaves. First its walk and talks end,
it lets go of what it lifts with others, and its needs, water and growth are settled.

| Event | Recorded by | Cause | Then |
| --- | --- | --- | --- |
| `place.departed` | the place left | the act | They are in no place: the event holds all of them. It is also the message, sent by the dispatch written in its transaction. |
| `place.arrived` | the place entered | the departure | They stand at the room's origin, at the later of the two places' times. |
| `place.refused` | the place entered | the departure | Nothing changes there. Its dispatch takes the refusal back. |
| `place.returned` | the place left | the refusal | They stand where they stood. |

An answer's command ID is worked out from the event it answers. Delivering a message again finds the
receipt and records nothing. No owner holds a lock, a connection or its lane while another works.

A place refuses with `place.no-room`, `place.already-here`, `place.things-full`, `place.actors-full`
or the check an arrival fails. A departure is refused with `place.held-by-…` while the place's own business names
who would leave: a plot, claim, trade, promise, order, process, encounter, portal, surface, relationship,
fastened tie, built structure or something several people hold up. No order or search sends anyone to another place.
A player does not cross yet, nor does what a player has handed over: a way out into another place is refused with
`other-place`. Players enter by the place that holds the entry space.

No time passes for whoever is on the way: their needs stand still, and their next decision
is as far off on arrival as it was. A message whose deliveries all fail is kept for an operator to
[replay](../runbooks/runtime.md), like any dispatch; until then its travellers are on the way.

[word-budget]: # (357)

## The clock, weather and news

Pausing, resuming and turning the clock, and setting the weather, are given to the first place; another
place refuses them with `place.world-input`. Each other place records the input once, in the first
place's order, with the first place's event as its cause. A clock change takes hold there at the same
world time. A game that ends stops the clock in every place, wherever it was played: the first place is
told and hands it on. Weather that a pack schedules is worked out by each place itself.

How long an act keeps a player busy is their place's alone. How fast a place's own time runs while it cannot keep up
([pace](runtime-world-commands.md#a-place-that-cant-keep-up)) is that place's alone: it is never passed on, and a clock
change from the first place leaves it. Where [time moves with play](time-with-play.md), an act moves the
time of its own place only; a place someone comes to first lives through the time up to their departure.

Perception, telling and calling stay in the place. What is known elsewhere came with someone or
something that crossed.

[word-budget]: # (174)

## Reading them back

Each place replays by itself from its own part of the birth
([replay](../runbooks/journal-replay.md)); an arrival's event holds all it needs.

`readingOrder(records)` merges the places' whole records into one list. Of each place's next event
whose cause is already listed, it takes the earliest by world time, then by partition ID. The list
depends on the records alone, never on when they were read or in which order they are given. A cause
missing from the records is a `ReadingOrderError`.

"Why" follows an arrival, return, clock change or weather back to its cause in the other place, and a
departure on to its answer there, for a reader who may see both.

[word-budget]: # (115)

## Scale

`apps/runtime/test/place-crossings.long-run.test.ts` runs 100 places, 100 travellers and 10,000
crossings nightly, killing owners' connections at random.
Dividing one place into lanes is refused for now (#1969).

[word-budget]: # (27)
