# play_hint

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_hint {level?, gameId?}` or `{backTo}`

[game help](../../../../packages/domain/docs/game-hints.md) (`nudge` by default, `pointer`, `answer`) or directions by place id. Show any `hint.cost` before sending `hint.action` with `play_act` on agreement, then ask again.
