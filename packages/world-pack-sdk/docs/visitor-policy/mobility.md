# Object mobility

An optional `mobility` record has three lists.

- `archetypes` names unique, unambiguous manifest archetypes by `id`. Their `mobility`
  ceiling is `anchored`, `space` or `world`. Omitted archetypes are anchored. An optional
  `container: {open: true}` marks an openable container and its initial state. Capacity
  belongs to the physical Containment component. For a surface such as a shelf, use
  `container: {open: true, placement: "on"}` so the player puts things on it and takes them
  off. Placement defaults to `"in"` (in and out of). It only affects the wording of acts.
- `acceptsGifts` lists unique public entity IDs that opt in to receiving gifts.
  The recipient must still be a present character. Its [`manner`](manner.md) may narrow what it takes.
- `bindings` contains exactly one world default and at most one binding per other target.
  Each binding has `policyId`, `policyVersion` (both strings), `scopeType`, `scopeId` and
  `rules`. The world target is the pack ID. Space, object and archetype targets name
  listed spaces, entities and mobility archetypes. Role and persona IDs come from the
  installed world's membership system.

Rules may specify `pickup`, `drop`, `give`, `moveWithinSpace`, `crossSpace`,
`placeInContainer` and `removeFromContainer`. Each value is `inherit` (also the meaning
of omission), `allow` or `deny`. Restrictions narrow the world default. An allow cannot
override a denial or the archetype ceiling. These bindings confer no object-use permission.
