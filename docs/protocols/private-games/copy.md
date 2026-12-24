# Copy a recorded game

With the world owner's bearer token, send `POST /v1/private-games/{gameId}/copy` with
only `{"position":1}` in the JSON body (with `agree`, under [Play together](play-together.md)), replacing `1` with the desired journal position.
The response has the same `answer`, `identity` and `token` as a guest start, with a fresh
game ID and guest identity. Use the returned token and `answer.gameId` to play the copy.
`@clockgrove/client`'s `PrivateGameClient.copy(gameId, ownerToken, position)` sends it and
decodes the response as a start.
It counts as one game and expires after 14 days of guest inactivity. Copying records an
inspection without extending the original's lifetime or changing its journal or snapshot.

Position 1 selects `started`. Replay includes actions and controls through the selected
position, with each action's recorded character choices made again for the copy's guest. A [turn](../../world-and-play.md#words-with-no-special-meaning) is indivisible. Selecting an action or any hearing or point it caused
includes all consequences of that action. Refusals have no journal position, so the
copy starts with an empty refusal history. An expedition's fatal action that answered `confirm`,
and an action that cancelled such a warning, are journaled: the copy replays them, so a warning
pending at the selected position is pending in the copy too. The copy request is the first call on the new game.
It leaves the source game’s call history unchanged.

A nonowner or an unavailable game yields 403 `authorization_refused`. An integer outside
the journal yields 404 `unknown-event`. A malformed body yields 400 `invalid-body`.
The usual authentication, body size and game capacity limits apply.

[word-budget]: # (251)
