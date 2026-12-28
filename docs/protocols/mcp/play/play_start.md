# play_start

[Guest play](../guest-play.md)

`play_start {name?, token?, entry?, time?, key?}`

Starts, enters a [private world](../../private-worlds.md) and gives its `invitation`; repeating `token` and `key` gives the same one; `key` alone gives a token.

If the player is in a game, `goals` gives its introduction, ending conditions in words and results for the player who meets them and the others. Starting or joining a game with `play_act` also gives these goals.

## Starting again

Use `play_start {token, privateWorldId, operation, confirmation?}` to
[restart or give up](../../private-worlds.md#starting-again-or-giving-up).
Ask the player the returned question before passing their confirmation.
