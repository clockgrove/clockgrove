# People

What someone knows how to do, how tired they are and what several lift together are facts of the
world. They follow one set of rules in a town and in a private world, for visitors and
[characters](../../kernel/docs/characters.md) alike. A pack that declares none of them has none.

[word-budget]: # (50)

## State

A person is a visitor's persona, whoever plays it, or a living character (`Holder`). `personIn(state, person)` finds
their facts:

| Field | Holds |
| --- | --- |
| `knowHow` | the ids they know, sorted; absent while they know none |
| `tiredUntil` | the [world time](../../../docs/world-and-play.md#time) by which they are wholly rested |

`WorldState.lifts` lists each lift asked for or up, by its thing:
`{objectId, people, bearers, asked, up}`. It is absent while there is none.

| Event | Says |
| --- | --- |
| `person.learned` | who learned what, `by` whom they were taught, what they read, or their own work. Optional `source` stays in the persona’s `lessons` |
| `person.worked` | the deadline `until` after work or declared `relief` from warmth or food |
| `way.released` | a character lets go of all agreed ways here before considering a shared load. The exits are visible, the beneficiaries private |
| `lift.asked` | who asked whom to lift what, and how many `people` it takes |
| `lift.answered` | who agreed or not, with the `others` in it, who are told |
| `lift.raised`, `lift.carried`, `lift.set-down` | one act by all its `bearers` |

[word-budget]: # (168)

## Know-how

The pack's [`knowHow`](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#know-how) says which uses need it. A use
is refused `know-how` to whoever lacks any kind that opens it.

`decideTeaching` is the one act of teaching. Whoever teaches must know it (`not-known`), whoever
learns must not (`already-known`), and both must be in one room (`not-present`). A player learns from a
character by asking it to `teach`; its `manner.heeds` says whether it will. Reading a thing the
pack names, or performing the declared act, teaches too.

[word-budget]: # (82)

## Tiredness

Under the pack's [`tiredness`](../../world-pack-sdk/docs/visitor-policy/single-player-game.md#tiredness), each act of work
moves `tiredUntil` on by `restMs`. `tirednessOf` counts the acts not yet rested from. At the `limit`
the next is refused `tired`, until enough world time has passed. Warm rest and meals can also shorten this deadline under the pack’s rules.

Work is picking up, putting in, taking out, lifting, and any use but eating or drinking. Walking,
talking, putting down and giving are not work.

[word-budget]: # (66)

## Lifts

A thing's [`people` fact](../../world-pack-sdk/docs/facts.md) says how many lift it.
Without the fact, it is two.

1. Someone here asks others, one at a time, until as many are asked as it takes.
2. Each agrees or not: a character at once, by its `heeds` and its body, and a player when they will.
3. The last to agree raises it, if all still may and [its owner](ownership.md#consent) allows. Each bears an equal share, by their own
   [body](../../kernel/docs/carrying.md#bodies) and roles, and has done one act of work.
4. Any bearer may take it through a way, and all go, or nobody does: each by their own
   [commons](commons.md) and roles.
5. When any of them lets go, leaves or dies, it is set down for all.

A character's rules ask by `character.lift`, `character.let-go` and `character.teach`. Whoever could
perceive a lift, from the room it leaves or the one it enters, perceives one act by all who did it.

[word-budget]: # (158)
