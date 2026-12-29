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
    { "id": "choose", "rule": "ordered", "first": 2, "end": { "count": 1 }, "deadlineMs": 172800000, "onTimeout": "pass" },
    { "id": "orders", "rule": "together", "lengthMs": 60000, "waitFor": "everyone", "advance": false }
  ]
}
```

A phase with rule `sealed` takes [orders in secret](sealed-rounds.md).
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

[word-budget]: # (232)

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

## Ordered seats

`first` counts from one in joining order, up to the minimum player count.
It defaults to one. Play wraps around to earlier seats, skipping players who gave up.
Each seat has its own optional positive `deadlineMs` in wall milliseconds.
Only a handoff or a new phase starts a fresh timer. At expiry `onTimeout`
passes this seat (`pass`, the default) or ends this phase for everyone (`advance`).
Without a timer the game can wait indefinitely.

Players read `turn.player` and, for timed turns, `turn.deadline` (Unix milliseconds as text).
The new player gets a personal game entry in perceptions and, where enabled, the notebook.
An ordered wait keeps the game and world alive even when everyone steps out.

[word-budget]: # (135)

## Character seats

Reserve seats with `turns.characters`. Leave at least one visitor seat.
Characters join with the first players and fill the least occupied sides first.

```json
[{
  "actorId": "beacon.master",
  "fallback": ["strike", "take"],
  "moves": [{
    "type": "visitor.use",
    "payload": {"use": "strike", "toolId": "beacon.hammer", "targetId": "beacon.glass"}
  }],
  "model": {"alias": "pilot", "maxCostMicrousd": 500}
}]
```

Optional `moves` give concrete visitor commands before ordinary visible offers,
plays from the character's hand and table moves. The game supplies the current
game and round for lays, draws and sealed submissions. Declare particular bids
or order lists this way. The player rules judge each candidate.

A model chooses each act from the seat's current view and recent accessible
memories, newest first when space is short. Seeing a whisper gives no words.
The model treats remembered speech as quotation.
`model.options` restricts the kinds offered. With no usable answer,
`fallback` names one preferred kind or a list in order.
Otherwise the first legal move wins. Passing is last. Agreement requires
`game-agree` in `acts`. The journal keeps the chosen acts for replay.
Play ends in abandonment if only characters remain above the minimum.

[word-budget]: # (185)
