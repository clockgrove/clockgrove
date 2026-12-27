# Assists and hints

Assists start off for every game, including copies. Call `PrivateGameClient.setAssists(gameId, token, true)`
to enable them. The setting survives undo, resume and restart. While enabled, every successful play
response includes `assists: true`, including refusals. Pass `false` to turn them off. When off, GET /hint
returns `{hint: null}` and POST /hint, GET /actions and GET /way-back refuse with `hints-off`.
A world that explicitly sets its hint policy to `off` keeps GET /hint null and refuses
POST /hint even after the player enables assists. These rules apply to local and hosted games.

Use `wayBack(gameId, token, place)` and `availableActions(gameId, token)` on the same client.
For duplicate names, pass `{ occurrence: 2 }` as the fourth argument to `wayBack`
(`&occurrence=2` over HTTP) to select the second distinct room with that name in first-visit order.
Routes follow visible exits and remembered passages, including paired returns in darkness,
between rooms visited since the last restart, including visits later undone.
The path is empty here and null for unknown, ambiguous or unreachable names. A route describes
the map even if a carried item prevents travel. Only the actions list checks current conditions.
No assist uses a model or takes a [turn](../../world-and-play.md#words-with-no-special-meaning).

POST /hint follows the [pack policy](../../../packages/world-pack-sdk/docs/visitor-policy/single-player-game.md).
It takes no turn. A missing or disabled policy returns `hints-off`. An exhausted route
returns `no-hint`. Neither refusal changes the game. Hints escalate from `nudge` to
`pointer` to `answer` and repeat the answer until progress. Each shown hint journals
a `hint-request` and a `hint` with its level, text, cost and request position as
`cause`. The score can go negative. The `/why-score` list includes
`{cause, cost, event: {kind: "hint"}}` for each active deduction. Undo keeps deductions
and starting over clears them.

An authored hint is shown unless a decision says it reveals something unseen; then the
pack's `unseen` text, or a default sentence, takes its place. The decision is given the hint
text, the names the player has seen and the names they have not, and answers yes or no.
Exact fast paths ask nothing: a hint naming an unseen ID, a game with nothing unseen, or a hint
whose every word is among the seen names. The verdict is journalled with its `hint-request`,
keyed by hint and discovery state, so a repeat in the same state, resume, copy and replay never
ask again. Journal reads show the request as `{kind: "hint-request"}` only. With no decision
model, a spent budget or a failed call, the name screen decides and nothing is recorded.
Walkthrough suggestions are never asked about.

[word-budget]: # (420)
