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
   it causes. A miss takes the same play time. Only residents who see it remember a failed attempt.
3. The journal keeps a `game-try` fact after the act's own events: the player, `test`, `result`, `happens` and
   `source: "client"`. The claim is that client's word, attributed to it.
4. The game it names is settled before any other, so no other game's ending changes what it comes to.

The receipt's `skill` is `{test, result, happens, words}`. A plain covered act takes fair in the first matching active game, with `source: "fair-default"` on its receipt and fact.
A physical preview branch takes none.

Ask first with `result: "preview"` on `visitor.try` or `shared_try`. The answer has `status: "preview"` and
`stakes: {test, does, results}`. Each result gives the authored words and whether the act happens. Unless
the author sets `preview: "words"`, it also gives your resulting score and ending result (null if still
playing). This settles immediate consequences on snapshots, with no play time, events or future actions.
The same rules apply when acting. A test cannot take or change what another player holds (`skill-not-yours`).

A claim can be refused with `no-skill-test`, `unknown-skill-result` or `not-begun`.

[word-budget]: # (233)
