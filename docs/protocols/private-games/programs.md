# Programs that play for guests

A [storyteller](../mcp/guest-play.md)'s program names its own guest in `play_start` and `play_join`
([programs](../mcp/guest-play.md#programs)). In the older private games it starts a [guest's](../../world-and-play.md#player) game and later resumes it from the
game's id alone over `/mcp`; there is no HTTP route for it. It sends `Clockgrove-Program: <token>` on
every `/mcp` request: a token from one of the world's trusted issuers, with no identity link needed;
not a service caller, not a guest token. It is not `Authorization`, which selects a member's tools,
nor a tool argument, which a model would see. Its `start_game` then also takes `agree:["harm"]`
([agreement](play-together.md)), and it alone is offered:

- `resume_game {gameId}` picks up a game this program started, as the same guest:
  `{gameId,narrator,token,answer,assists?,howTo,suggestions}`.

A resume counts as the guest's access: it restarts the 14-day interval and records a call. Each
token is fresh: keep it in memory only and store just `gameId`. Refusals: 401 `untrusted-host`
("This world does not trust the caller."), from `start_game` too; 403 `not-host` ("Only the program
that started this game can resume it."), also for unknown, expired or another program's games; 409
`game-finished` ("This game has ended."). Without the header a caller is an ordinary guest.

[word-budget]: # (198)
