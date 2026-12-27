# Act lengths and what rouses a player

These matter in a world whose time moves with play
([time that moves with play](../../../../docs/protocols/time-with-play.md)), and nowhere else.

```json
{
  "actLengths": { "plot-water": 120000, "move": 30000 },
  "rousing": [
    {
      "event": "weather.changed",
      "text": "Rain wakes you.",
      "when": { "rainIntensity": 10000 }
    }
  ]
}
```

`actLengths` changes how long a kind of act takes, in milliseconds of the world's time, from 0 to a
day. A kind it leaves out keeps the engine's length. `rousing` lists up to 64 marks: the event that
ends a player's wait early, and what they are told. `when` narrows a mark to events whose payload
holds those values. An act or an event the engine doesn't have is refused, and so is a length for talk,
[orders](../../../kernel/docs/orders.md), sounds, showing, passing a [private piece](holdings.md), listening, touching, looking closely, a game's acts or [taking an act back](../../../../docs/protocols/undo.md), which never take time.
`play` is the length of playing a thing's media: a private piece is played in no time.
