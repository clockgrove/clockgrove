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
  structural relationship, a process, plot, exchange, encounter, surface, priced stock with its seller or built structure. The build
  names what does. Nor may a pack fasten a way between two places, or let
  [water](../../packages/world-pack-sdk/docs/waters.md) close one: its two sides would disagree. A
  fastening that drives a place's water is in that place.
- Each place must pass the world's checks by itself. The limits on things and actors hold for each
  place; the seeded world as a whole must still be within one place's limits.

At birth each place becomes the partition of its first space, with its own stream, state, pending
work and random streams. After an [opening](kept-worlds.md), run as one world, the places divide it as it ended;
the build refuses an opening that ends with something spanning two. A place's owner is named from tenant, world, timeline and that space
([route names](runtime-world-commands.md#route-names-and-epochs)), so a request reaches it directly, whichever of
the place's rooms it names. The server prepares, admits and reads by the place's record, but judges the caller by
their membership of the room they named, whose scope the receipt keeps. A person or service changes only
what is in that room, the surfaces of its things and ground included: anything else is refused with `place.other-room`.
A player's body is not held to that room: it stands where it entered or walked within the place, and does there what
the pack lets any player do. A preview names the place's first room.

A name is the world's: `object.create` refuses, with `place.name-taken`, an ID that anything in any place has ever had,
on the way or gone, and any name of the forms the engine gives what it makes itself (`isEngineName`). Whatever makes a thing takes its name under one lock for the world, in the transaction that
records it. The graph refuses to change what kind of node a name is, also to a writer who may not read that node.

[word-budget]: # (237)

## Crossing

A character leaves by `character.go` into a room of another place, or an operator sends a thing with
`place.depart` (`objectId`, `toSpaceId`, `reason`; grant `runtime:world-move-object`) out of the room it has authority
over. The pack's mobility holds for both. What it carries
and whoever it leads go too, each still as warm, wet, heavy or tired as it was, its lid open or shut as it stood, and what it has heard
that ended or closed one of its [stances](../../packages/kernel/docs/stances.md). A [search](../../packages/kernel/docs/pursuit.md) ends where it leaves. First its walk and talks end,
it lets go of what it lifts with others, and its needs, water and growth are settled.

| Event | Recorded by | Cause | Then |
| --- | --- | --- | --- |
| `place.departed` | the place left | the act | They are in no place: the event holds all of them. It is also the message, sent by the dispatch written in its transaction. |
| `place.arrived` | the place entered | the departure | They stand at the room's origin, at the later of the two places' times. |
| `place.refused` | the place entered | the departure | Nothing changes there. Its dispatch takes the refusal back. |
| `place.returned` | the place left | the refusal | They stand where they stood. |

An answer's command ID is worked out from the event it answers. Delivering a message again finds the
receipt and records nothing; one a place could not record leaves no receipt and is delivered again.
Whoever is on the way when a game ends the world still arrives or goes back. No owner holds a lock, a connection or its lane while another works.

A place refuses with `place.no-room`, `place.already-here`, `place.things-full`, `place.actors-full`
or the check an arrival fails. Whoever returns is taken back even where the place has filled up since: it then holds more than its
limit, and nobody arrives, is made or is conceived there until it is back within it. A departure is refused with `place.held-by-…` while the place's own business names
who would leave: a plot, claim, trade, promise, stall, order, process, encounter, portal, surface, relationship,
child on its way whose other parent stays, fastened tie, latch that drives its water, built structure or a load without its bearers. No order or search sends anyone to another place.
A photo or recording a player brought stays too (`place.held-by-media`), where it can be shown and deleted.
A player goes by a way out of a room that leads into another place, with what they hold; the act names the room they act by from
then on (`crossing.spaceId`), and a guest is given a token for it. The events above hold their body, known in the other place by the membership they have of its first
room; a `VisitorTransition` beside each says they went, came in or came back. They keep their needs, tiredness and
know-how and standing acts. A bound act follows the same player and thing, or ends with a reason in its holder's private look.
A line follows within and between places. Each follows once with their own permissions and load.
The line stops at anyone who cannot go.
Bearers cross together with their load.
A confirmed setback across places sends only the recovered player and retained possessions.
Care precedes departure. The empty exit records no walk, tracks or learned route.
A missing membership or sealed order bars passage (`other-place`). Arrival locks and rechecks every exact room membership.
One lost on the way returns the whole party with its original possessions and instructions (`place.no-membership`).
What a player hands to a character goes where the character goes, and nowhere without them.

Players enter by the first place, which the build requires to hold the entry space, by a membership of its first room or the
entry space; one of another room is refused with `other-room`. A person has one body: while it is anywhere in the world or on the way, joining is
refused with `already-here`, and `maximumPlayers` counts players in every place. Whoever left by one place and
joins again is as they were when they left, which is the cause of their joining. A player is [removed](private-worlds.md) where they stand, by someone who may remove them there too, in a room of that place
both are members of; on the way they cannot be.

No time passes for whoever is on the way: their needs stand still, and their next decision
is as far off on arrival as it was. A message whose deliveries all fail is kept for an operator to
[replay](../runbooks/runtime.md), like any dispatch; until then its travellers are on the way.

[word-budget]: # (357)

## The clock, weather and news

Pausing, resuming and turning the clock, and setting the weather, are given to the first place; another
place refuses them with `place.world-input`. Each other place records the input once, in the first
place's order, with the first place's event as its cause. A place that was away takes all it missed, the oldest first. A clock change takes hold there at the same
world time. A game that ends stops the clock in every place, wherever it was played: the first place is
told and hands it on. Weather that a pack schedules is worked out by each place itself.

How long an act keeps a player busy is their place's alone. How fast a place's own time runs while it cannot keep up
([pace](runtime-world-commands.md#a-place-that-cant-keep-up)) is that place's alone: it is never passed on, and a clock
change from the first place leaves it. Each place's water rises and falls by its own time. Where [time moves with play](time-with-play.md), an act moves the
time of its own place only; a place someone comes to first lives through the time up to their departure.

Whether [an owner's yes](../../packages/domain/docs/ownership.md#consent) is asked goes by the players who have been in the whole world.
At entry a recall can name a thing carried elsewhere. The owning place checks the request again
before sending it by ordinary departure and arrival. It returns to its first placement. A change of
hands before delivery can invalidate the request. Perception and conversation stay in the place. What is known elsewhere came with someone or
something that crossed.

[word-budget]: # (174)

## When an act is taken back

An [undo](undo.md) in a private world takes every place back to the same point. A message between places
is on its way exactly when its event is in play and no answer to it is:

| Sent | Answered | After the undo |
| --- | --- | --- |
| before the point | before it | Nothing changes. |
| before the point | after it | It is on its way again and is delivered again, under a command ID that also counts the answers taken back. |
| before the point | not yet | It is delivered once. |
| after the point | or not | It never happened, and no place records it. |

An answer names the undo line its message was read on, and so does whatever a place must live through before it.
If an undo came between, each is refused as an `undo-line` conflict, records nothing, and the message is read again.

Every other place records the undo too, reached or not, in the undo's own transaction: `ClockPolicyChanged` with the
reason `Undo`, caused by the `undone` event. Its revision and clock version go on from its last ones, and
its clock goes on from the time the furthest place had at the point. A clock change still on its way then
tells of the clock as the undo set it going. Until a pause on its way arrives, the other
place's time runs on, as with any pause. An advance that a place had not finished at the point goes on
from there, its chunks under IDs that name the new undo line.

[word-budget]: # (190)

## Reading them back

Each place replays by itself from its own part of the birth
([replay](../runbooks/journal-replay.md)); an arrival's event holds all it needs.

`readingOrder(records)` merges the places' whole records into one list. Of each place's next event
whose cause is already listed, it takes the earliest by world time, then by partition ID. The list
depends on the records alone, never on when they were read or in which order they are given. A cause
missing from the records is a `ReadingOrderError`.

"Why" follows an arrival, return, clock change or weather back to its cause in the other place, and a
departure on to its answer there, for a reader who may see both. It follows a player's joining again back to how they left.

[word-budget]: # (115)

## Scale

`apps/runtime/test/place-crossings.long-run.test.ts` runs 100 places, 100 travellers and 10,000
crossings nightly, killing owners' connections at random.
Dividing one place into lanes is refused for now (#1969).

[word-budget]: # (27)
