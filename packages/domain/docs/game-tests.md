# Tests of skill

A client may settle how well its player did something, never what is so. A game can declare
[tests of skill](../../world-pack-sdk/docs/visitor-policy/games.md#tests-of-skill-in-a-game), and one that declares none
takes no claims. Only a game that players start may, so everyone in it began it or was invited.

`visitor.try {gameId, result, type, action, confirmCommandId?}` carries one ordinary command: `type` is
`visitor.move`, `visitor.use`, `visitor.mobility` or `visitor.sense`, and `action` that command's own payload
fields. `result` is `good`, `fair` or `poor`. One rule (`packages/domain/src/game-options/tests.ts`)
settles it in every world:

1. The world's rules decide the act as if it were sent alone. What they refuse stays refused, and what they warn
   of is warned of first, whatever is claimed.
2. The claim picks the result the pack declared for that act. One that `happens` is the act, with everything
   it causes. One that does not changes nothing, and nobody perceives it.
3. The journal keeps a `game-try` fact after the act's own events: the player, `test`, `result`, `happens` and
   `source: "client"`. The claim is that client's word, attributed to it.
4. The game it names is settled before any other, so no other game's ending changes what it comes to.

The receipt's `skill` is `{test, result, happens, words}`. The same act sent plainly is no claim: it happens as ever.
A preview branch takes none.

A claim can be refused with `no-skill-test`, `unknown-skill-result` or `not-begun`.

[word-budget]: # (233)
