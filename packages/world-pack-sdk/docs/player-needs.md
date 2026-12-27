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
- [Stepping out](visitors.md#stepping-out) uses the existing `steppedOutBody` field.

The declaration accepts no other fields. A pack cannot give a player's consent to lasting
harm or death.

[word-budget]: # (145)

## Danger and recovery declarations

With `game.harm` set to true, the SDK accepts either or both of these fields in
`playerNeeds`. This describes the pack data. Runtime adoption follows separately.

```json
{
  "dangers": [{
    "spaceId": "mine.shaft",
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

Omit `setback` for final death. Otherwise name an open visitor space outside the
dangers. Drop all directly carried things with `"all"`, or list distinct visitor
entity ids to drop if carried. An empty list keeps everything. Set `extinguish`
to put out carried lights, including those dropped. Deduct `healthCost` from
10000 on waking. A cost of 0 through 9999 leaves the player alive.

[word-budget]: # (174)
