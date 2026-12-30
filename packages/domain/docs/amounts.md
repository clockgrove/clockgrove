# Amounts

Anything can come in an amount: twenty logs, forty sheep, a purse of coin. An amount is one thing
with a count, `resource: {kind, quantity}`, so it costs the same whatever the count. `food` and
`water` are built in and follow the same rules. The engine names no other kind.

## Physical materials and pours

Use exact ids in a thing’s `material` fact or physics component. A fact takes precedence
for contact. `MATERIAL_KINDS` lists the built-in ids. Add or override rows in the
world behavior policy, using `kinds: []` if nothing is counted.

```json
{
  "schemaVersion": 1,
  "kinds": [],
  "materials": [
    {"id": "concrete", "hardness": 5, "brittle": 1, "bears": 12, "wear": 8,
     "frictionMilli": 750, "restitutionMilli": 100, "element": "hard", "mendedBy": ["mortar"]},
    {"id": "mortar"}
  ],
  "pours": [
    {"id": "coolant", "wets": true, "burns": false, "extinguishes": true}
  ]
}
```

Omitted fields keep the built-in values. A new id starts with `generic` properties and
can be mended with itself. `hardness` ranks impacts, `brittle` adds damage steps,
`bears` multiplies the container mass, `wear` counts uses per wear step (positive),
and `rigid` allows a bar. Surface coefficients use [thousandths](component-catalog.md).
Choose the [water and fire response](../../world-pack-sdk/docs/facts.md) with `element`.
`mendedBy` lists accepted repair stock. A body's `mends` must include the target id or
its built-in family, such as `wood` for `oak`.

A pour id names what a holder's `holds` fact contains. Each row specifies all three
flags. Water wets and extinguishes, oil burns, and grain has all flags off. A pack can
override any of them. See [contact and spills](../../kernel/docs/elements.md).

## Declaring kinds

Optional `WorldBehaviorPolicy.amounts` is `{schemaVersion: 1, kinds, recipes?, clashes?, materials?, pours?}`, at most 64 of each.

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

## Acts

`resource.*`, `object.give`, `trade.*`, `purchase.grant` and `boundary.exchange` take any declared
kind. These are new, each by whole units:

| Command | Journals | Effect |
| --- | --- | --- |
| `amount.divide {objectId, quantity}` | `amount.divided` | part becomes a new thing beside the rest |
| `amount.single {objectId}` | `amount.divided` with `name` | one leaves and is an individual |
| `amount.join {fromObjectId, toObjectId}` | `amount.joined` | as much as fits goes into another |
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

## Rules over world time

A [declared process](ecology.md#declared-process-inventory-causes) may take a turn of `amount.settle`:
`{schemaVersion: 1, objectId, kind, change: "make" | "use", quantity, perObjectId?, when?}`. `quantity`
is for each unit of `perObjectId` when it is given, such as a ration for each soldier. `when:
{phases?, temperatures?, burning?}` limits turns to those conditions. With `burning: true`,
the holder must be lit. A `use` rule spends its fuel, recording `extinguish: true` when the last
unit goes. The light stays out until refuelled and lit again. A rule takes what there is, and
`amount.settled.short` says how much was lacking. Only the process itself may send the command, at its
own time, so a month settled at once equals one lived through.

A resource may declare a positive `capacity`. Joins leave the excess at the source (an
indivisible amount must fit whole). A scheduled `make` fills only the remaining room.
A burning resource may declare `lightNotices: {lowAt, low, out}`. Visitors who can see
the flame see `low` on the first burn at or below the positive threshold and `out`
on extinction, which takes precedence. Pouring the last fuel into another holder
extinguishes the flame immediately. Adding fuel clears `lowReported`. A visitor lit
through an opening who cannot identify the lamp sees only dimming or the onset of darkness.

## Visitors

Visitors act through `visitor.commons` with `amount-divide {objectId, quantity}`,
`amount-join {objectId, withObjectId}`, `amount-single {objectId}`,
`amount-give {objectId, quantity, to}` and `amount-make {recipeId, times}`. They act on what they hold or
what lies loose beside them, and make from what they hold. The fact is `{action: "amounts", personaId, changes}`, and `visitor.mobility` events beside it say whose hands things are in. Either side of a [trade](trades.md) may be some of a declared kind.

Units go no further than the [archetype](../../world-pack-sdk/docs/visitor-policy/mobility.md) they are in
lets it: none leave an anchored amount for a loose or carried one, nor one that keeps to its room for one
that need not.

A use on a group records `lost: {kind, quantity}`, not a condition: `strike` and `pry` take what a blow
does, and `consume` one. The group is never marked or broken. Consuming the last records both, and it
stays, empty, even if made. A `hit` instead [breaks or cracks one](../../kernel/docs/breakage.md#groups-and-stores).
A cracked unit, or one mended heavier, joins no others and takes no more.

## What a look says

`amountInWords` says one, two, a few (3 to 5), several (6 to 9), the nearest ten, and from 100 too
many to count. Only the holder is told the number (`counted`), if they can
[count](../../kernel/docs/examining.md#what-is-told) it.

## Clashes

A pack can add up to 64 `clashes` beside recipes. Each names a pair of groups at a place.
For example, with a named `clash` stream in the manifest:

```json
{
  "id": "crossing",
  "spaceId": "ford",
  "left": {"objectId":"guard","ground":3,"cover":1,"tiredness":2,"supplies":4,"orders":"hold"},
  "right": {"objectId":"riders","ground":0,"cover":0,"tiredness":1,"supplies":2,"orders":"charge"},
  "chance": "even"
}
```

Each rating is worth 0 to 10 fighters. Pressure is one plus one per full five fighters after
adding ground and supplies, subtracting tiredness and adding five for a charge. Negative strength
counts as zero. Protection is cover plus one for holding. Each side loses the other side's pressure
less its own protection, at least one. Both losses use the counts before the clash. Leave one
survivor so an acting group never dies by a count change.

A visitor here in the light may commit through `visitor.commons` with
`{kind:"amount-clash", id:"crossing"}`. Both groups must be loose, visible and
permitted targets of a strike under [consent](ownership.md#consent). No individual is struck.
The offer and the first command’s confirmation warning tell the terms. Repeat the action with
`confirmCommandId` beside `action`, naming that warning at the same revision. One draw gives one extra loss
to the left if negative, otherwise to the right, still leaving one survivor. Omit `chance`
for no draw.

The receipt gives both losses with pressure, protection and the extra loss flag. Those who
see or hear the clash learn the losses. Others can hear a witness tell it by ordinary speech.
