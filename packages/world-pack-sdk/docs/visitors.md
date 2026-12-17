# Visitor policy

A pack may include one policy resource of type `clockgrove.visitor-policy` with `schemaVersion`
1. The author chooses which places and descriptions visitors can see.

- `spaces` lists records with `id`, `name`, `description`, `exits` and optional `denyEntry`.
  Each exit has a local `name` and a `to` ID in this list. Names match exactly and must be
  unique within the space. A return journey needs its own exit.
- `entrySpaceId` names a listed space open to visitors. A space with a `denyEntry` message
  remains visible as a destination, but visitors cannot enter it. Write the reason for them.
- `entities` lists public `id`, `name` and `description` records. Use current world placement
  to determine which described actors are present.

All strings are nonempty and trimmed. IDs are unique within each list and must identify exactly
one manifest space or actor respectively, including across versions. Pack validation refuses
ambiguous references and invalid routes with `INVALID_POLICY`, and a second policy with
`DUPLICATE_POLICY`. Read a decoded installed resource with `parseVisitorPolicy`.

## Object mobility

An optional `mobility` record has three lists.

- `archetypes` names unique, unambiguous manifest archetypes by `id`. Their `mobility`
  ceiling is `anchored`, `space` or `world`. Omitted archetypes are anchored. An optional
  `container: {open: true}` marks an openable container and its initial state. Capacity
  belongs to the physical Containment component.
- `acceptsGifts` lists unique public entity IDs that opt in to receiving gifts.
  The recipient must still be a present character.
- `bindings` contains exactly one world default and at most one binding per other target.
  Each binding has `policyId`, `policyVersion` (both strings), `scopeType`, `scopeId` and
  `rules`. The world target is the pack ID. Space, object and archetype targets name
  listed spaces, entities and mobility archetypes. Role and persona IDs come from the
  installed world's membership system.

Rules may specify `pickup`, `drop`, `give`, `moveWithinSpace`, `crossSpace`,
`placeInContainer` and `removeFromContainer`. Each value is `inherit` (also the meaning
of omission), `allow` or `deny`. Restrictions narrow the world default. An allow cannot
override a denial or the archetype ceiling. These bindings confer no object-use permission.
