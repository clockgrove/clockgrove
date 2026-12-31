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
- `quorum` is required with settings. Give a positive integer or a share above zero
  and at most one. For example, `{"share": 1, "outOf": 4}` requires three yes votes from
  ten eligible residents. Round up once when the proposal opens. Only those
  eligible then may vote, even if another resident qualifies later.
- `votingMs` sets the voting period in world milliseconds (default 86400000).
  The proposer votes yes. At closing, yes must reach quorum and outnumber no.
  Voting ends early if the remaining votes cannot change the result.
  `cooldownMs` sets how long the same setting must wait after either result
  (default zero).
- `terms` adds requirements to the roles above. Each `action` (`claim`, `build` or
  `vote`, including proposals) takes one default rule and may follow one setting.
  A matching `when` replaces the entire default. Give at most one rule per option.
  Omit any requirement to leave it unrestricted.

## Resident votes

Use `voters` to name the placed residents who can weigh proposals. Each
`residentId` is a distinct character object id. Give each voter a list of
distinct `work` labels and a `weights` record. A weight is a nonnegative integer
for one kind of effect. An omitted weight counts as one and zero ignores that
kind. Optional `proposeAt` is the positive integer threshold for raising a
proposal. A voter declaration grants no role or permission. Optional `postingId`
names the visitor thing where people can read about the vote.

An option of either kind can list `effects`. Each gives a signed integer
`amount`, a `reason` and a `target` that depends on its `kind`. Use an archetype
id for `goods`, a work label for `work`, a visitor space id for `room`, a placed
character object id for `resident` or a lifecycle household id for `household`.
Effects describe what matters to voters. They grant no goods or access.

For example, add this voter to the commons and the following option to a
choice setting to describe how a later ferry would help a night worker.

```json
{"voters":[{"residentId":"reedmoor.ferryman","work":["night shift"],"weights":{"work":2},"proposeAt":4}]}
```

```json
{"id":"late","label":"Late ferry","effects":[{"kind":"work","target":"night shift","amount":2,"reason":"Night workers can get home."}]}
```

## Terms

For example, a crew can require three active world days, two completed acts
in total from the named list, a signed-in member and activity in the last week.
Days require an environment with a day length. Act names follow the same
rules as [game points](games.md) for `acted`. A room counts for each holder.
Here the crew may build one room each until the course changes to Venus,
where zero closes building.

```json
[
  {"action":"vote","days":3,"acts":{"names":["move","wait"],"count":2},"signedIn":true,"withinMs":604800000},
  {"action":"build","maxRooms":1},
  {"action":"build","when":{"settingId":"course","optionId":"venus"},"maxRooms":0}
]
```

A larger commons may combine settings, land and recipes.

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
