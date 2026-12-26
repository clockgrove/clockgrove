# Game turn declarations

The optional `turns` field of a living-world game describes which acts belong to it
and how players share them. This contract covers pack validation and command enforcement.
The world alarm wakes for the earliest open deadline, even when time follows play.

```json
{
  "acts": ["take", "drop"],
  "pieces": ["counter"],
  "leaveOnExit": true,
  "phases": [
    { "id": "trade", "rule": "free", "end": { "act": "drop" } },
    { "id": "choose", "rule": "ordered", "end": { "count": 1 } },
    { "id": "orders", "rule": "together", "lengthMs": 60000, "waitFor": "everyone", "advance": false }
  ]
}
```

A piece names a visitor entity or a private piece dealt in this game. Only one
turn declaration can claim it and that game runs once at a time. Leaving on exit
requires the game's `space`.

A named end belongs to `acts`. An ordered turn needs an end, as does a free
phase that leads to another. A together round gives each player `lengthMs` of
world time, at most a day. An optional end lets a player finish earlier. The game
waits for `everyone` or just those `present`. Optional `deadlineMs` measures
elapsed wall time from opening, including time away. At expiry unfinished players pass.
A late wake closes one round. The next deadline runs from settlement. A paused
world keeps its deadline until play resumes.

Only the sole game starting with the world in a pack with `time` set to `play`
can declare `advance` true.

[word-budget]: # (221)

## Playing

A player can use a declared act on a piece or address the game directly.
Use the visitor length name for an act (`take` also names pickup, `play` a
private piece). Examining a piece and speaking remain free. Passing uses
`visitor.commons` with action `{kind: "game-pass", gameId}`. Leaving the space
with `leaveOnExit` counts as giving up. Stepping out retains the seat.

The player view shows the phase, personal progress and the next ordered player.
A free phase ends on one player's trigger, an ordered phase after each active
seat finishes in joining order. Together, acts spend their declared lengths
inside the round. An act must fit. Only closure can earn the whole interval.
Phases cycle. Journal facts replace current progress at each change.

[word-budget]: # (145)
