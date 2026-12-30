# Fastenings in a living world

The visitor policy's `fastenings` use the [pack rules](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#fastenings).
A visitor names an exit here or a reachable thing with `visitor.fasten {target, word?}`,
`visitor.unfasten {target}` or `visitor.force {target, toolId?}`. The key must be carried.
An exit's whole name is the exit, whatever a thing here is called. A lock with a `word`
fastens again when `word` matches it as spoken. A wrong or missing word gets the
clue. The record never keeps the word.
A carried tool with `pry` doubles the push. `visitor.brace {objectId, exit}` sets down
a carried thing against a way. Picking it up, putting it inside something,
lifting it together, moving it away or removing it clears the brace. Returning
the thing to the room leaves the passage clear until someone braces it again.

Either end of a tie may lie inside open containers in the room. Both ends must
rest there, including their outermost containers. A closed lid gives the same
opening clue as trying to take the contents out. Once tied, neither an end nor
its container can be carried away from the other end.

For example, add `"word": "Silver morning"` to a lock. A visitor or resident
saying that whole phrase in the thing's current room or at either paired face
opens it. Case and runs of whitespace are ignored. Punctuation counts. Every
matching fastening opens, leaving bars and braces in place. A whisper counts
only with `"allowWhisper": true`. The audience stays the same. Clues never quote
the declaration, and replay uses the recorded fastening ids.

The world's `fastenings` records changed conditions by fastening id and braces by
object and passage. Both faces share a condition. A force attempt checks
[ownership](../../domain/docs/ownership.md#consent) before trying. Both `held` and
`forced` make a noise that carries two ways and take the ordinary minute of work
where time moves with play. Other fastening acts take the ten seconds of handling.
A pack can change [act lengths](../../../docs/protocols/time-with-play.md).
The journal records the change and the sound separately. Replay uses the recorded
effects and listeners.

Trying a held way reveals its fastening by sight in light or by touch. A keyhole
can suggest a key the visitor directly carries without naming it. The push clue
compares unaided strength with the lock and far braces together. Without either
sense the way only feels blocked, and no fastening operation is suggested.
In darkness, when the pack has fastenings, touch permits the same attempts
to fasten, unfasten or force each known way or named thing. Guessing an unseen
way gives the same answer as trying to travel that way.

`visitor.bar {objectId, targetId}` lays a loose or carried rigid thing of armful
or two-person size against a loose container or unopened target of `open`.
The bar blocks access even after a lock opens. Moving either thing releases
the bar without changing the lock. A carried bar goes through the ordinary
drop, so a thing that breaks on landing cannot hold the lid.

## Marks in living worlds

A broken fastening shows marks of force in sight, on either face of a door
or on the thing itself, including close examination. A failed attempt leaves none.

Anyone walking over soft footing leaves a trail at each soft end of the
passage. It points toward the exit or in from the return way. Short, ordinary
and tall bodies leave small, medium and large prints. Unspecified height counts
as ordinary. For a shared lift the leader sets the trail. Prints name nobody. A local look requires sight and light.

The last trail per space lasts one simulation day. A new walk replaces it.
Rain washes exposed ground. Covered ground stays dry and a rainy sky never
takes a print. The movement record carries the tracks so replay needs no pack.

[word-budget]: # (116)

Examining a place or thing can also reveal broken holds by touch. A place
reading names only what the observer can identify and otherwise reports
marks on something or on a passage.
