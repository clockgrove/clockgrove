# Player starts

The pack SDK validates this declaration. The game assigns a start at admission.

A visitor policy can declare `starts` on a game in `games` with `start.on` set to `players`.
Here two players begin play and a third can join later. The policy declares
[visitor bodies](visitor-policy/people.md#visitor-bodies) including `boatwright`.

```json
{
  "allocation": { "by": "seeded", "stream": "seats" },
  "initial": [
    {
      "id": "one",
      "body": "boatwright",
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

An initial or reserved start can name a declared `body`. For a seat without
one, the game first uses `starts.invitedBody` for an invited join, then the
first matching membership role in `starts.roleBodies` (for example
`[{"role":"engineer","body":"mechanic"}]`), then the shared default.
The assignment records the result, so later role changes do not redraw it.
Offer roles through choice ids, or assign them by order or seeded draw. An invited
player who joins late takes the next reserved start. The invite grants no choice
of body outside these rules. The assigned start stays private.

Only `id` is required. Name an open visitor space, visitor entities and policy know-how ids.
An amount names a whole stock and its expected positive count. Allocate each thing once
across all games and keep `atOnce` at one for physical allocations. Beliefs are private
statements. A private holding has a distinct piece id, a name and an optional description.
Keep the pack with the host. Only choice ids are suitable for a public menu.
