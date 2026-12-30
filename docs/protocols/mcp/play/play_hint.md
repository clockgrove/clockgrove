# play_hint

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_hint {level?, gameId?, preview?}`, `{backTo}` or `{history, before?}`

[game help](../../../../packages/domain/docs/game-hints.md) (`nudge` by default, `pointer`, `answer`) or directions by place id. Show any `hint.cost` before sending `hint.action` with `play_act` on agreement, then ask again. `preview: true` gives the price without the hint.

`history: true` alone lists past replies, newest first. Pass the answer's `earlier` as `before` for older ones.

Pass `{assists: false}` alone to turn off hints, purchases, directions and suggested acts for yourself in this world. Your history stays available. Pass `{assists: true}` to turn them back on. Assists start on.
