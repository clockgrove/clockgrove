# Declaring sides in a game

The optional `sides` list belongs to one of the visitor policy's [games](visitor-policy/games.md).
Players start the game (`start.on` is `players`) and only one instance can run at a time.
Here is a game for up to three players, one in the north and up to two in the south.

```json
{
  "sides": [
    {
      "id": "north",
      "name": "North Valley",
      "capacity": 1,
      "holds": { "places": ["orchard"], "things": ["cart"], "people": ["grower"] },
      "onAbandon": { "kind": "invite" }
    },
    {
      "id": "south",
      "name": "South Valley",
      "capacity": 2,
      "holds": {},
      "onAbandon": { "kind": "dissolve", "property": "release" }
    }
  ]
}
```

Give each side a distinct id and a positive whole capacity. Together the capacities must
equal `players.max`. List visitor spaces under `places` and visitor entities under `things` or
`people`. Omit empty lists. Games may overlap, so each space or entity may belong to only
one side across the policy.

Choose what happens when the last member leaves. Use `{"kind":"hold"}` to keep the side
as it stands, `invite` for an invited successor, or `dissolve` with `property` set to `release`
to return what the side held to common use.

[word-budget]: # (189)
