# Game turn declarations

The optional `turns` field of a living-world game describes which acts belong to it
and how players share them. This contract covers pack validation. Command enforcement
and runtime scheduling come in later parts.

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
elapsed wall time from opening, including time away.

Only the sole game starting with the world in a pack with `time` set to `play`
can declare `advance` true.

[word-budget]: # (221)
