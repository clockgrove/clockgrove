# Carry on in another app

A guest can go on as the same visitor in another app, or play from two at once, with a pass: five
plain words that work once, for ten minutes. Unlike an
[invitation](../../world-and-play.md#invitation), a pass carries on as the one who asked, so show it to that player alone.

- `POST /v1/private-games/passes` with the guest's token and `{"gameId"?}` answers
  `{pass, expiresAt}` (ISO time). With `gameId` the pass carries them into that game; without it,
  into the token's town or private world ([guest play](../mcp/guest-play.md)). Each guest has one
  live pass, so a new one replaces the last. Only a digest is stored. Refusals: 401
  `invalid-token`; 403 `not-a-guest` for a visitor of another trusted issuer, who signs in to the
  other app instead; 404 `unknown-game` for a game they are not in; 403 `guests-not-shared`
  without `gameId` when guest entry is closed for that scope.
- `POST /v1/private-games/carry-on` with `{"pass", "endOld"?}` and no credential answers a game's
  pass with what [joining](play-together.md) answers, for the same visitor where they stand now: the
  same `identity` and a new `token`. It answers the shared space's pass with
  `{token, scope, narrator}`, as `POST /v1/private-games/guest` does. Letter case, spaces and
  punctuation between the words do not matter. A used, replaced, expired or unknown pass, or one to
  a game its visitor is no longer in, answers the same 403
  `{"error":"pass-refused","reason":"This pass can't be used."}`.

Living passes require current membership both when issued and when used. Invited watchers can carry on watching only. Stepping out preserves the stay. Leaving or removal ends it, even if the player returns. A failed membership check answers `pass-refused`. The owner's model call search with `clientReports: {}` includes each successful transfer as `carried-on`, reported by `runtime` with the player's world persona.

The token that asked for the pass keeps working. `"endOld": true` ends that token, and no other of
the visitor's: from then on it answers 401 `invalid-token` everywhere, the shared space included.
Carrying on counts as the visitor's access: it restarts the 14-day interval and records a call. A
finished game can still be carried on, to read it. The client calls are
`PrivateGameClient.pass(gameId, token)`, with `undefined` for the shared space, and
`PrivateGameClient.carryOn(pass, {endOld?})`, which answers either shape: `answer` marks a game's,
`scope` the shared space's.

[word-budget]: # (390)
