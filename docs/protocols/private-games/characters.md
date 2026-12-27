# Characters

Any private game can have characters, a cave's beside its own hermit and tinker, and an
expedition's beside its light and treasure. A pack's
[visitor policy](../../../packages/world-pack-sdk/docs/visitor-policy/single-player-game.md#characters) declares `game.characters`. Each
character stands at its place. `people` lists those in the player's place as `kind: "inhabitant"`,
and `talk`, `hush` and `shove` are offered there. In a pack without characters, each is refused
`unknown-character`.

`talk` takes `characterId` and `topic`, the player's question in plain words of at most 1000
characters; a longer one is refused `invalid-action`. Talking to a character in the player's place
takes one [turn](../../world-and-play.md#words-with-no-special-meaning); one elsewhere is refused `not-present`. The answer's `speech` holds the reply as
`{speaker, text}`. The reply draws only on what that character perceived in this game and what the
pack says they knew. A character perceives each accepted act of a visitor in its own place: by
sight where the place is lit, by hearing in the dark. It perceives nothing elsewhere, and never a
thing's description or what the player found. The prompt calls a visitor "the visitor", or
"visitor 1", "visitor 2" and so on in a shared game, where the character remembers each by name;
no name or guest id reaches a model. The turn's journal entry stores the reply's words and their source: `model`,
or `fallback` with why (`off`, `budget` or `failed`), as the talk action's `reply` in
`GET /journal`; a submitted action carrying `reply` is refused. Resume, undo, copies and replay give the
same words and never call a model. With no model, a spent budget or a failed call, the character
answers the pack's `unavailable` line and play goes on. A local world given a gateway key and
`--spend-cap` asks its model gateway for the reply before the turn is stored, never inside the
game's transaction, as one world-attributed call within the cap; a keyed act already stored is
answered from its record without a call. When the game changed what the character would be
asked while the model answered (an undo, or another visitor's turn there), the act is refused 409
`game-changed` and nothing is stored. A local world without a key replies with that line
(`off`); a hosted world asks as [Hosted](hosted.md) describes. A reply changes nothing: no thing moves and no point is earned.
In a cave, a pack character's talk follows the same path and leaves the cave as it was:
the tinker does not walk. A character there sees an act in its room when the room is daylit or
a visitor's lantern burns there, and otherwise hears it. Every visitor in its room hears the reply.

`shove` pushes the character `characterId` here, a deed it and whoever else saw it remember, and
`hush` asks it not to tell anyone what it knows of the player; its `speech` says whether it will.
Each takes one turn and calls no model. A character may [act on what it
believes](../../../packages/simulator/docs/private-game.md#word-of-deeds) in a talk: the journaled
`reply` then carries `act`, and `fetched` for a fetch. A thing a character guards is refused
`guarded`. A cave or an expedition has neither act.

Every answer lists `people`: each person the player perceives now, as `{id, name, kind}` with
`kind` `visitor` or `inhabitant`, never the player (`[]` in packs without characters). An
answer adds `speech`, the `{speaker, text}` lines heard during that turn, when someone spoke;
a refusal has none. Use `talk`, `say`, `give` and `wait` from the [action table](actions.md).

Each named character, thing and space in an answer (`people`, speakers, the `look` and its
entities, `inventory` and `found`) carries `proper: true` or `article` next to its name when
the pack [declared how the name reads](../../../packages/world-pack-sdk/docs/visitor-policy/names.md), and
nothing otherwise.

[word-budget]: # (610)
