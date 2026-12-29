# Orders

A player sends a character to do something somewhere else, and learns what came of it only when word
comes back. The rules are in `src/visitor/families/ordering.ts` (giving, questioning, detaining,
hearing) and `src/world/orders.ts` (every step between). The record is `WorldState.orders`, in
`packages/domain/src/orders.ts`. It all goes by [the world's clock](../../../docs/world-and-play.md#time).

## Giving one

`visitor.order {characterId, place, task, word}`. `place` is a room's id or name, `word` is how word
comes back, and `task` is one of:

| Task | Done when, as the character stands there |
| --- | --- |
| `{kind:"find", objectId}` | the thing or person is there, in nobody's hands and in no container |
| `{kind:"take", objectId}` | they found it and took it up; `word` must be `return` |
| `{kind:"tell", objectId, text}` | the person is there; they hear the words, and may recall them |

`objectId` is an id or a name. A name or id of something hidden that the player has not found stays
mere words, which nothing at the place is ever matched with.

The character's `manner.heeds` must list `go`, and `take` for a `take`. One who has promised to go
somewhere, is on another order, is on a lead, leads someone or lifts something with others sets out on nothing. The way is the
quickest that their body and load can take, there and back, through no `denyEntry` room and no `high`
or `steady` exit. A `take` also has to be one the giver's own rules allow: the pickup, and every exit of
the way back with the thing in hand. What is another's needs that owner's yes, for the character and
the giver both, [as things stand](../../domain/docs/ownership.md) when it is reached for. One not allowed comes back `refused`. A refusal speaks of the character, the way and the player's words. How things are at
the place is never told: an order for something that isn't there is taken all the same.

Each room takes the exit's `way.minutes`, or five world minutes. Who is walking, resting, eating or
drinking finishes first. Who is in an [exchange](characters.md#exchanges) with another player sets out
when it would lapse; one still open when a carrier leaves a room is broken off.

## On the way

A step falls due at the order's `nextAt`, and `world.advance` stops there. Each is one event, whose
cause is the event that gave the order:

- `order.moved`: the carrier is in the next room, with what they hold.
- `order.told`: they whisper the words of a `tell` to the recipient alone. The giver learns at
  dispatch that the message is to be whispered. Only successful word back confirms the whisper.
- `order.tried`: they tried the task. Taking a thing up is [seen](deeds.md) by whoever is there, and is [work](../../domain/docs/people.md#tiredness). The result is `done`, `missing`, `too-dark`, `refused` (it
  cannot be taken) or `hands-full`. They see by the [same light as visitors](visitor-senses.md), including a lamp inside a box with its lid open.
- `order.held`: something keeps them (`cause`). They try again after five minutes, then ever less often,
  hourly at most.
- `order.stopped`: they got no further. Someone held for a day gives up, a dead one ends it, and so do
  thirty days, to the minute. A fetched thing is put down there.
- `order.arrived`: word is in the room the order was given in.
- `order.reported`: the player heard it.

An order stopped before `order.tried` was never carried out. [Why](../../../docs/protocols/scene-protocol.md)
for the command that gave it lists its `orderSteps`, each with its `eventId`, `step`, `objectId` (the
carrier), `spaceId`, `simulationTime` and any `result` or `cause`: the last says where and why it stopped. Only
who holds `runtime:world-inspect` and may read `operator_evidence` gets them: a player's own Why leaves
them out, and so tells no more than the word that came.

## Word

| `word` | Who brings it | What it says |
| --- | --- | --- |
| `return` | the character | everything |
| `runner` | the first who is at the place, heeds `go`, is free, with empty hands, and can take every exit of the way | only whether it was done |
| `letter` | the same runner, or the character | everything |

With nobody free to run, the character comes back. A runner stays where they brought word, and the
character stays at the place.

A player in the room hears word as it arrives. Otherwise it waits: a letter lies in that room, and
spoken word stays with its carrier. `visitor.hear {}` takes all that waits where the player is.

`knownOrders` is the player's own account, which a look carries as `orders`. `word` is null until it
reached them, whether the order is under way, held or lost, so silence never says which.

## Meeting a carrier

Anyone in the same room may stop a carrier:

- `visitor.question {characterId}` costs them five world minutes. They say where they came from and what
  they are to do, but not who sent them or the words they are to say; a hidden thing the asker has not found is "something". A runner knows only whether it was
  done, and nobody knows what a letter says. To the player who sent them they give their word at once.
- `visitor.detain {characterId}` keeps them for as long as the visitor stays in the room.

## Bounds

A world holds 64 orders and a player eight. A new one takes the place of the player's oldest that was
heard of, or one over thirty days old that nobody is on the way with. A way is 64 rooms at most, and 16 characters at most are
looked to as runners.
