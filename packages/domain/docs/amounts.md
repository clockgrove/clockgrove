# Amounts

Anything can come in an amount: twenty logs, forty sheep, a purse of coin. An amount is one thing
with a count, `resource: {kind, quantity}`, so it costs the same whatever the count. `food` and
`water` are built in and follow the same rules. The engine names no other kind.

[word-budget]: # (52)

## Declaring kinds

Optional `WorldBehaviorPolicy.amounts` is `{schemaVersion: 1, kinds, recipes?}`, at most 64 of each.

| Field of a kind | Meaning |
| --- | --- |
| `kind` | its id: lowercase words joined by hyphens, never `food` or `water` |
| `one`, `many` | the unit in words: `log`, `logs` |
| `mass` | grams each unit weighs |
| `splits` | whether part may leave the rest; one that does not still loses units |
| `archetypeId` | the pinned archetype (`id@version`) of an amount an act makes |
| `description` | what a look says of one an act made |
| `names` | names for those who leave their group |
| `lostPerBlow` | units one blow takes; 1 unless given |
| `uses` | what a visitor may do with a tool to one made; needs `physics` |
| `food`, `feeds`, `serves` | its [tending facts](../../kernel/docs/characters.md#tending) |
| `physics` | `{material, shape, breakable}` of one made from things with none to share |

A recipe is `{id, name, uses: [{kind, quantity}], makes: {kind, quantity}}`. `validateAmounts` refuses
an unknown kind or archetype at its field. A world that holds a kind it does not declare is refused
(`amounts.state-matches-policy@1`).

[word-budget]: # (204)

## Acts

`resource.*`, `object.give`, `trade.*`, `purchase.grant` and `boundary.exchange` take any declared
kind. These are new, each by whole units:

| Command | Journals | Effect |
| --- | --- | --- |
| `amount.divide {objectId, quantity}` | `amount.divided` | part becomes a new thing beside the rest |
| `amount.single {objectId}` | `amount.divided` with `name` | one leaves and is an individual |
| `amount.join {fromObjectId, toObjectId}` | `amount.joined` | all of one goes into another |
| `amount.make {actorId, recipeId, times, fromObjectIds, intoObjectId?}` | `amount.made` | uses up what the recipe says and makes the rest |
| `amount.settle {...}` | `amount.settled` | a declared rule's turn |

- A new thing's id is `amount.<kind>.<digest>`, from the revision that made it. It is `made: true`,
  `partOf` what it was divided from, and leaves the world when nothing is left of it. A thing the pack placed stays, empty.
  A world holds at most 1,024 made things.
- An individual is an amount of one with `individual: {name}`. Its history is the journal of its id;
  `amount.joined` keeps its name. Nothing joins an individual.
- A group that acts (it has `needs`) keeps at least one unit. Its death takes them all:
  `lifecycle.died` says how many as `lost: {kind, quantity}`.
- `resource.quantity-conservation@1` balances every kind against the journaled events.

[word-budget]: # (220)

## Rules over world time

A [declared process](ecology.md#declared-process-inventory-causes) may take a turn of `amount.settle`:
`{schemaVersion: 1, objectId, kind, change: "make" | "use", quantity, perObjectId?, when?}`. `quantity`
is for each unit of `perObjectId` when it is given, such as a ration for each soldier. `when:
{phases?, temperatures?}` leaves out turns at other times. A rule takes what there is, and
`amount.settled.short` says how much was lacking. Only the process itself may send the command, at its
own time, so a month settled at once equals one lived through.

[word-budget]: # (87)

## Visitors

Visitors act through `visitor.commons` with `amount-divide {objectId, quantity}`,
`amount-join {objectId, withObjectId}`, `amount-single {objectId}`,
`amount-give {objectId, quantity, to}` and `amount-make {recipeId, times}`. They act on what they hold or
what lies loose beside them, and make from what they hold. A [trade](trades.md#visitor-offers) between two
visitors may name a declared kind on either side. The fact is `{action: "amounts", personaId, changes,
tradeId?}`, and `visitor.mobility` events beside it say whose hands things are in.

Units go no further than the [archetype](../../world-pack-sdk/docs/visitors.md#object-mobility) they are in
lets it: none leave an anchored amount for a loose or carried one, nor one that keeps to its room for one
that need not.

A use on a group records `lost: {kind, quantity}`, not a condition: `strike` and `pry` take what a blow
does, and `consume` one. The group is never marked or broken. Consuming the last records both, and it
stays, empty, even if made.

[word-budget]: # (150)

## What a look says

`amountInWords` says one, two, a few (3 to 5), several (6 to 9), the nearest ten, and from 100 too
many to count. Only the holder is told the number (`counted`), if they can
[count](../../kernel/docs/examining.md#what-is-told) it.

[word-budget]: # (41)
