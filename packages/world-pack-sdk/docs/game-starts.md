# Player starts

The pack SDK validates this declaration. Applying starts during play is a separate step.

A visitor policy can declare `starts` on a game in `games` with `start.on` set to `players`.
Here two players begin play and a third can join later.

```json
{
  "allocation": { "by": "seeded", "stream": "seats" },
  "initial": [
    {
      "id": "one",
      "place": "bank",
      "held": ["rope"],
      "amounts": [{ "thing": "purse", "quantity": 3 }],
      "knowHow": ["knot"],
      "beliefs": ["The boat returns at dusk."],
      "holding": { "id": "keeper", "name": "Keeper" }
    },
    { "id": "two", "place": "pier" }
  ],
  "late": { "reserved": [{ "id": "three", "place": "pier" }] }
}
```

Use opaque, distinct start ids. With `{"by":"choice"}` a player names an available id.
With `{"by":"order"}` each takes the next start in list order. Seeded allocation names a
manifest random stream for a draw without replacement. Supply between `players.min` and
`players.max` initial starts. Once the minimum is reached, only reserved starts apply,
in order, up to the remaining seats. To bar late entry use `"late": {"refuse":"The boat has left."}`.

Only `id` is required. Name an open visitor space, visitor entities and policy know-how ids.
An amount names a whole stock and its expected positive count. Allocate each thing once
across all games and keep `atOnce` at one for physical allocations. Beliefs are private
statements. A private holding has a distinct piece id, a name and an optional description.
Keep the pack with the host. Only choice ids are suitable for a public menu.

[word-budget]: # (225)
