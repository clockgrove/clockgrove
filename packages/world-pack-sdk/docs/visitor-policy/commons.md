# Commons

An optional `commons` record lets guests share a world. Builders claim spaces and
build rooms on empty lots. Residents make objects from shared materials and vote
on shared settings. Omit the record and nothing changes. Every field but `claims` is required.

- `builderRoles` lists one or more distinct roles. Builders may claim, build,
  describe, share and set access.
- `residentRoles` lists one or more distinct roles. Residents may make and name
  objects, raise proposals and vote.
- `claims`, optional, is `{standing, lapse?}` ([claims](../../../domain/docs/claims.md)): `stays` or
  `clears` for a room given up, and when an untended claim lapses. Its `tending` acts are `access`,
  `build`, `describe`, `keep`, `make` and `share`.
- `claimable` lists distinct visitor spaces a builder may claim. It may be empty.
- `lots` lists one or more distinct visitor spaces held empty for building. A lot
  needs a `denyEntry`, has no exits, and no listed space has an exit to it. A
  space cannot be both claimable and a lot.
- `materials` lists the world's supply. Each has a distinct `id`, a `name` and a
  positive integer `quantity`.
- `recipes` lists what residents can make. Each has a distinct `id`, a `name`, a
  `description` and one or more `inputs`. Each input names a declared `material`
  once, with a positive integer `quantity`.
- `settings` lists shared hours that residents vote on. Each has a distinct `id`,
  a `name` and a `spaceId`, a listed space that is neither a lot nor the entry space. `dayLengthMs` is
  the length of a day in milliseconds, a positive integer. `options` lists one or
  more choices, each with a distinct `id`, a `label`, `opensAtMs` and
  `closesAtMs`. A choice opens before it closes, within the day. `initial` names
  the option in force at the start. `closedReason` is what a guest hears when
  the space is closed.
- `quorum` is the number of votes that decides a proposal. It is an integer of
  at least 2.

```json
{
  "builderRoles": ["mason"],
  "residentRoles": ["neighbor"],
  "claimable": ["reedmoor.green"],
  "lots": ["reedmoor.empty-plot"],
  "materials": [{ "id": "willow", "name": "willow withies", "quantity": 40 }],
  "recipes": [
    {
      "id": "basket",
      "name": "basket",
      "description": "A round basket of woven willow.",
      "inputs": [{ "material": "willow", "quantity": 4 }]
    }
  ],
  "settings": [
    {
      "id": "bathhouse-hours",
      "name": "bathhouse hours",
      "spaceId": "reedmoor.bathhouse",
      "dayLengthMs": 86400000,
      "options": [
        { "id": "mornings", "label": "mornings", "opensAtMs": 21600000, "closesAtMs": 43200000 },
        { "id": "all-day", "label": "all day", "opensAtMs": 0, "closesAtMs": 86400000 }
      ],
      "initial": "mornings",
      "closedReason": "The bathhouse door is latched until its hours come round."
    }
  ],
  "quorum": 3
}
```
