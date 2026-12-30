# Tests of skill

Only invited or starting players in a begun [game with tests](../../world-pack-sdk/docs/visitor-policy/games.md#tests-of-skill-in-a-game)
can report a result. Send `visitor.try {gameId, result, type, action, confirmCommandId?}` with
`type` one of `visitor.move`, `visitor.use`, `visitor.mobility` or `visitor.sense` and `action` its payload fields.

Preview with `result: "preview"` on `visitor.try` or `shared_try`, or a `try` through `play_act`. Expect `status: "preview"` and
`stakes: {test, does, results}`. Each of `good`, `fair` and `poor` gives `words` and `happens`. Unless
the author sets `preview: "words"`, it gives your `score` and `ending` result (null if still
playing). A blocked result gives `code: "needs-piece"` and the player-facing `reason` instead.
For an irreversible act, `stakes.warning` gives the confirmation code and reason. Previewing
does not confirm the real act. Snapshots settle consequences without advancing time or emitting events.

The world checks the act again when tried. Ordinary refusals and warnings apply first. A test cannot
take or change what another player holds (`skill-not-yours`). A miss takes the act's time. Only sight
witnesses remember the failed attempt.

The client reports the result, so the world has no odds to preview.
The receipt gives `skill: {test, result, happens, words}`. The journal records the player and
`source: "client"` in a `game-try` fact. A plain act takes fair in the first matching active game,
which settles first. Its receipt and fact say `source: "fair-default"`. Physical previews skip tests.

Other refusals include `no-skill-test`, `unknown-skill-result` and `not-begun`.

[word-budget]: # (233)
