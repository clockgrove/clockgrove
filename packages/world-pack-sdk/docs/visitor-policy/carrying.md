# Carrying

`carrying: true` opts the world into [carrying](../../../kernel/docs/carrying.md): what a body
holds depends on its hands, its strength and each thing's mass and size, read from the pack's
[plain facts](../facts.md). Omit it and visitors carry as before. Any other value refuses with
`INVALID_POLICY` at `.carrying`.

An exit may add `way: {emptyHanded?, width?, bears?, climb?, high?, steady?, minutes?}`:

- `emptyHanded: true` requires no cargo, including shared loads, even without `carrying`.
- `width` is `tight`, `ordinary` (the default) or `wide`.
- `bears` is the positive integer grams the way takes.
- `climb: true` marks a way that must be climbed.
- `high: true` marks a way out of one person's reach. It takes a leg up from someone there.
- `steady: true` marks a way that will not hold still for one person, such as a loose ladder.
  Someone must steady it.
- `minutes` is how many world minutes, 1 to 10,080, the way takes a character sent through it with an
  [order](../../../kernel/docs/orders.md); five when omitted. A player's own move is unchanged.

`high` and `steady` apply in any shared game ([together](../../../kernel/docs/together.md)),
whether or not it carries. The space a `high` or `steady` way leaves must have another way out,
and the space it reaches a way back, that one person can take alone, so a friend leaving strands
nobody. That way out must lead to a space without `denyEntry`. Validation refuses a pack
without one with `INVALID_POLICY` at the exit's `way`.

A heavily laden visitor cannot climb or squeeze through a tight way. A cart needs a wide way
and firm footing.
