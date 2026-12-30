# Commons

An optional `commons` record lets guests share a world. Builders claim spaces and
build rooms on empty lots. Residents make objects from shared materials and vote
on shared settings. Omit the record and nothing changes. Each part is optional. Omitted collections are empty except the two role lists,
which each default to `["world-member"]`. For example, a crew can vote on its course with just

```json
{
  "settings": [{
    "kind": "choice",
    "id": "course",
    "name": "Course",
    "initial": "mars",
    "options": [{"id": "mars", "label": "Mars"}, {"id": "venus", "label": "Venus"}]
  }],
  "quorum": 3
}
```

- `builderRoles` lists one or more distinct roles. Builders may claim, build,
  describe, share and set access.
- `residentRoles` lists one or more distinct roles. Residents may make and name
  objects, raise proposals and vote.
- `claims`, optional, is `{standing, lapse?}` ([claims](../../../domain/docs/claims.md)): `stays` or
  `clears` for a room given up, and when an untended claim lapses. Its `tending` acts are `access`,
  `build`, `describe`, `keep`, `make` and `share`.
- `claimable` lists distinct visitor spaces a builder may claim. At least one is required for lots or claim rules.
- `lots` lists distinct visitor spaces held empty for building. A lot
  needs a `denyEntry`, has no exits, and no listed space has an exit to it. A
  space cannot be both claimable and a lot.
- `materials` lists the world's supply. Each has a distinct `id`, a `name` and a
  positive integer `quantity`.
- `recipes` lists what residents can make. Each has a distinct `id`, a `name`, a
  `description` and one or more `inputs`. Each input names a declared `material`
  once, with a positive integer `quantity`.
- `settings` lists what residents vote on. Each has a distinct `id`, a `name`,
  a `kind` of `choice` or `hours` and one or more `options`, each with a distinct
  `id` and a `label`. The `initial` option id applies until a vote passes.
  Only `hours` settings take a `spaceId` (neither a lot nor the entry space),
  a positive integer `dayLengthMs` and the `closedReason` guests hear outside
  opening hours. Each hours option adds `opensAtMs` and `closesAtMs`, in that
  order within the day.
- `quorum` is required when there are settings. It counts votes needed to decide a proposal. It is an integer of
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
      "kind": "hours",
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
