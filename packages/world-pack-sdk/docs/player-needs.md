# Player needs in a visitor policy

The pack SDK accepts `"playerNeeds": {}` in a visitor policy to select the resident
[wellbeing rules](../../domain/docs/wellbeing.md) for players. The pack must supply a world
behavior policy with `wellbeing` and its required `environment`. Omitting `playerNeeds` leaves
players outside those rules even when residents have needs.

A declaration can also name clothing and the knowledge used to interpret symptoms.

```json
{
  "playerNeeds": {
    "clothing": ["winter.coat", "winter.mittens"],
    "diagnosis": "first-aid"
  }
}
```

- `clothing` lists distinct visitor entity ids eligible to be worn for warmth. Omission lists
  no clothing. Listing a thing gives nobody possession of it.
- `diagnosis` names a declared `knowHow` id for reading the cause of visible symptoms. Omission
  grants no diagnosis.
- [Stepping out](visitor-policy/stepping-out.md) uses the existing `steppedOutBody` field.

A pack cannot give a player's consent to lasting
harm or death.

[word-budget]: # (145)

## Danger and recovery declarations

With `game.harm` set to true, the SDK accepts either or both of these fields in
`playerNeeds`. See [visitor care](../../../docs/protocols/visitor-anchors.md) for warnings and confirmation.

```json
{
  "dangers": [{
    "spaceId": "mine.shaft",
    "residents": true,
    "warnings": [
      { "afterMs": 0, "text": "The air stings." },
      { "afterMs": 5000, "text": "Leave now!" }
    ],
    "fatalAfterMs": 8000
  }],
  "setback": {
    "wakeSpaceId": "mine.hut",
    "drop": ["mine.lamp"],
    "extinguish": true,
    "healthCost": 2000
  }
}
```

Each space may appear once. Count continuous exposure in whole world milliseconds.
Give at least one warning, in increasing order, before fatal risk. Zero means on
entry. The threshold cannot confirm a death for the player.

Set `residents` on a danger to include living residents and animals with needs.
Each gets the warnings in its own room and loses all health at the deadline.
Leaving resets exposure. Omit the flag or set it to false for players alone.

With `playerNeeds.finalDeath` true, confirmed death clears that timeline's saves
and blocks undo, even with a setback. By default death leaves
history intact. At zero health, ask with `fatal`. A fresh look repeats the
private question and both answers in `condition.fatalQuestion` while it applies.

Omit `setback` for permanent bodily death. Otherwise name an open visitor space outside the
dangers. Drop all directly carried things with `"all"`, or list distinct visitor
entity ids to drop even from inside a kept bag. Dropped containers keep their
contents. An empty list keeps everything. Set `extinguish` to put out carried
lights and unsealed fires, including those dropped. Deduct `healthCost` from
10000 on waking. A cost of 0 through 9999 leaves the player alive.

[word-budget]: # (269)

## Harm from others and the world

For a living pack, declare the health lost per incident in the visitor policy.
The SDK validates these steps. The declaration alone neither supplies agreement
nor changes a body.

```json
{
  "livingOnly": true,
  "game": { "harm": true },
  "playerNeeds": {
    "harmSteps": {
      "blow": 500,
      "fall": 1000,
      "collapse": 3000,
      "deepWater": 2000,
      "battles": [{ "gameId": "siege", "loss": 1500 }],
      "residents": true
    }
  }
}
```

Both flags are required. Choose at least one cause. A blow can come from
a player or resident. Use `fall` for a falling thing and `collapse` for a
structure giving way. Each battle names a distinct game in `games` and
applies only to its losers. Omit a cause or game to leave it harmless.
Include `residents: true` to apply the same steps to residents.

Each cost is a whole number from 1 to 10000 (full health). Repeated hits
can bring health to zero. Death still requires personal confirmation
and uses the [recovery rule](#danger-and-recovery-declarations).
