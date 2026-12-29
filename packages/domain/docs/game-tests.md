# Tests of skill

Only invited or starting players in a begun [game with tests](../../world-pack-sdk/docs/visitor-policy/games.md#tests-of-skill-in-a-game)
can report a result. Send `visitor.try {gameId, result, type, action, confirmCommandId?}` with
`type` one of `visitor.move`, `visitor.use`, `visitor.mobility` or `visitor.sense` and `action` its payload fields.

Ask first with `result: "preview"` on `visitor.try` or `shared_try`, or a `try` through `play_act`. The answer has `status: "preview"` and
`stakes: {test, does, results}`. Each of `good`, `fair` and `poor` gives `words` and `happens`. Unless
the author sets `preview: "words"`, it also gives your resulting `score` and `ending` result (null if still
playing). A blocked result gives `code: "needs-piece"` and the player-facing `reason` instead.
For an irreversible act, `stakes.warning` gives the confirmation code and reason. Previewing
does not confirm the real act. This settles immediate consequences on snapshots without play time or events.

The world checks the act again when tried. Ordinary refusals and warnings apply first. A test cannot
take or change what another player holds (`skill-not-yours`). A miss takes the act's time. Only sight
witnesses remember the failed attempt.

The receipt gives `skill: {test, result, happens, words}`. The journal records a `game-try` fact with the
player and `source: "client"`. A plain covered act takes fair in the first matching active game, with
`source: "fair-default"` on receipt and fact. That game settles first. Physical preview branches take no tests.

Other refusals include `no-skill-test`, `unknown-skill-result` and `not-begun`.

[word-budget]: # (233)
