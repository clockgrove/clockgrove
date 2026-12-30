# Time that moves with play

In a world whose [time](../world-and-play.md#time) moves with play, the clock stands still until a
player acts, and then moves by the part of the act beyond the present. The world lives through that time as a town
does: the same due work, in the same order, with rules, routines, weather and growth. After a night
it holds the events and state of a town that lived through the same night with the same acts.

Code: `packages/application/src/timeline-clock.ts` (the clock), `world-command/play-time.ts` (what an
act does to it), `packages/kernel/src/visitor/lengths.ts` (lengths) and `livePlayed` in
`apps/runtime/src/world-commands.ts` (living through it).

## Which worlds have it

A pack's clock policy has an optional `time`, for the [private worlds](private-worlds.md) born from it:

| `time` | A world started from the pack |
| --- | --- |
| `own`, or absent | Its time runs on its own, as the town's does |
| `play` | Its time moves with play |
| `either` | The starter says, with `time` (`own` or `play`). Unsaid, it runs on its own |

A start that asks for a time the pack doesn't offer is refused 409 `time-not-offered`. The choice is
part of the world's birth: its stored clock policy has `time: "play"` from the start, and the same
`key` with another `time` is refused 409 `key-used`. Such a world takes no clock control and no
`world.advance` from outside (`clock.moves-with-play`). A fork of one is an ordinary paused
world, since nobody plays in it.

## What an act takes

Each kind of act has a length. The defaults are the `lengths` of each
[family of act](../../packages/kernel/docs/visitor-families.md), and a pack's
[`actLengths`](../../packages/world-pack-sdk/docs/visitor-policy/time.md)
changes them, except for talk, [orders](../../packages/kernel/docs/orders.md), sounds, showing, listening, touching, looking closely at a thing,
[private pieces](../../packages/domain/docs/private-holdings.md), a game's acts and [taking an act back](undo.md), which never take time.

| What | Takes |
| --- | --- |
| Looking around, `why`, a recap, a notebook, a hint | Nothing, and leaves nothing on the record |
| Saying, asking, whispering, answering, sending a character on an errand, questioning or detaining one, hearing word, saying no to a lift, making a sound, showing, listening, touching, looking closely at a thing, joining, leaving, keeping or giving up a claim, starting or leaving a game, showing, passing or playing a [private piece](../../packages/domain/docs/private-holdings.md) | Nothing. Whoever could perceive it does; what a close look finds stays the visitor's own |
| Any other accepted act | Its length: by default 10 s for handling a thing or an amount, alone or together, 1 min for most, 3 min for watering, 1 h for building |
| A try that was ruled on and changed nothing | Its length |
| Words that became another act, or an act sent with a [test of skill](../../packages/domain/docs/games.md) | That act's length only, however the test went |
| A refusal, or an answer that it can't be done here or wasn't understood | Nothing |

The world judges and records every act at the present. For the clock alone, its start is the
later of the start of the last act that moved time and the time its player was free. Raising,
carrying or setting down a shared load uses the latest free time among the players bearing it
and spends that time for each of them. Nobody waits for a player to take a turn.

The clock advances only to an end beyond the present. Even an act that fits entirely inside
the current interval records a new policy with the same anchor. Its `shared` field keeps the
interval start and the busy ends still ahead of that start. A wait closes the interval.

The act and the clock's move are one transaction. The answer comes once the world has lived through
the time, which the world's owner does by itself. Past 20 s the answer is 503 `world_catching_up`, and
sending the same command again waits for the same act; a guest's tool answers `pending`, with the
`retry` that `play_act` takes. An act that follows waits too, and so does
a player's look. An act that takes no time also answers once the work due before it, and the rules it
set off, are done. What a restart leaves undone, also past the last deadline, is lived through by the
world's alarm, or before the next act or look, the rules of its last step included.

## Waiting

`visitor.wait` (the act `sleep` of `play_act`) lets time pass, for at most a day:

- `until`: the next time the world's day comes to a phase by name, to `morning` (its first bright
  phase) or to a time as `HH:MM`
- `minutes`: 1 to 1,440
- neither: until something happens

Each placed player must wait or give standing permission. A held request commits immediately
and returns `waitingFor`, the persona ids whose word is missing. It moves no time. The last
word takes everyone to the earliest requested end still ahead, consuming all waits. Acting
withdraws that player's wait, even when the act takes no time. Nobody consents by being quiet.
Each principal, membership and persona combination votes separately, even when people share
a persona. A watcher has no vote. Leaving for good also ends the skip permission. Leaving ends participation and releases a pending wait if
the remaining players agree.

Send `allowSkip` alone on `visitor.wait` (the act `sleep`) to give (`true`) or withdraw (`false`)
permission without requesting a wait. The choice lasts across visits until changed. It can
release a pending wait. Clock changes record choices and absolute ends in `skip`, omitted from
visitor receipts along with busy times.

A wait ends early at the first event the pack marks as `rousing`. The answer has the time it ended,
`simulationTime`, and in `roused` what the pack says of the event. The clock stops where the event
happened, and nothing due later is done. A [game's](../../packages/domain/docs/games.md) ending rouses
nobody by itself: one that stops the world ends the wait there, and time for good. A time limit is
noticed at the first deadline lived past it, as in a town. The answer is read from the record, so the same command sent
again gets the same one, whatever the clock has done since.

Refusals: `time-runs-on` (this world's time runs on its own), `nothing-rouses`, `no-day`, `unknown-time`, `too-long`.

## Models

No step waits for a model. Where a pack asks one to settle a character's close call, the character
does what the built-in choice says, and the answer is held for that character's next decision. The
step that takes it records it as its input, so a replay needs no model. An answer the next decision
doesn't offer is dropped. The world's owner stores an answer until the step that took it is on the
record, and asks the model again only then, so a step that failed finds the same answer when it is
tried again: its claim spent nothing (`held` in the receipt's `utility_dispatch`), so the next try
takes it over. The owner marks an answer with the command of the step that takes it before that step can
commit. After a crash it looks up that command's receipt, so an answer already on the record is not used
again. A place that [moves to a new owner](../runbooks/runtime.md#where-owners-run) sends its
held answers there before the new owner can take a step; if they can't be sent, the place doesn't
move. A restart loses only a call still under way, as if the model had not answered, and a move only
one still under way when the answers are sent. One step's calls are made one after another, so together they stay within its budget.

## The record

Every move of the clock is a `ClockPolicyChanged` event with the whole new policy, in the transaction
that moved it: `reason` names the command, `simulationAnchor` is where the clock now stands, and `wait`
is the wait under way or ended, with what roused the player. The last one is the clock. Wall time is in
none of the arithmetic. An act's own is `<commandId>:event:clock`, so its number says nothing of the
private events before it.
