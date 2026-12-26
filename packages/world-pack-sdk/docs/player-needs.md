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
