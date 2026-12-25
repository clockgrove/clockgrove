# Start and resume

Send `POST /v1/private-games` with no body. The response contains `answer`, `identity`
(with `issuer` and `subject`) and a [guest](../../world-and-play.md#player) bearer `token`. It also has `opening` when the
visitor policy gives one; show it before the first place. A cave or expedition adds its stated
`goal` in words (a copy has neither). Save both `answer.gameId` and the
token. The world's dedicated guest issuer signs it for 365 days so a local campaign can span
sessions. Treat it as a secret. It grants no shared-world membership.

Alternatively, start with `Authorization: Bearer <token>` from a trusted personal issuer.
You play as that visitor and receive no new token. For every subsequent request, use the
bearer header with a current token for the same issuer and subject. The opaque `guestId`
identifies that pair in play. Missing or invalid credentials return HTTP 401. Reading an unknown
game or another player's game returns 403 `authorization_refused`. Play commands on either return
404 `unknown-game`. The local world owner can inspect any game. Only its player can change it.

A guest game expires after 14 days of inactivity and a game started with another trusted
personal issuer expires after 365 days. Each authenticated read or action by the player
restarts that interval, including a refused action. At the next authenticated private-game
access in that world, the server deletes expired games and their journals before serving
the request. Inspection by another viewer does not extend the lifetime. Expired games
receive the same responses as unknown games.

[word-budget]: # (249)
