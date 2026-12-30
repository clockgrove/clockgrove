# play_notebook

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_notebook {about?, before?, beforeAct?, board?, gameId?, presents?}`

Their [notebook](../../notebook.md): what they perceived and were told, and by whom. With `board: true` the page also comes as a picture with its description. An ended game's `gameId` adds what really happened, once the world has released it.

The first page also has `acts`, the player's own last 20 acts and refusals as [`play_recap`](play_recap.md) gives them.
Pass `earlierAct` as `beforeAct` for older ones.
