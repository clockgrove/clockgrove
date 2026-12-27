# Visitor policy

A pack may include one policy resource of type `clockgrove.visitor-policy` with `schemaVersion`
1. The author chooses which places and descriptions visitors can see.

- `spaces` lists records with `id`, `name`, `description`, `exits` and optional `denyEntry`.
  Each exit has a local `name` and a `to` ID in this list. Names match exactly and must be
  unique within the space. A return journey needs its own exit.
- `entrySpaceId` names a listed space open to visitors. A space with a `denyEntry` message
  remains visible as a destination, but visitors cannot enter it. Write the reason for them.
- `entities` lists public `id`, `name` and `description` records. Use current [world](../../../docs/world-and-play.md#world) placement
  to determine which described actors are present.

Use one spelling for a name across spaces, entities, groups, amount kinds (both forms)
and named individuals. The same rule applies to exits within each space. Comparison ignores
default-ignorable characters, normalizes Unicode (NFKC), lowercases, collapses whitespace
and drops an initial “a”, “an” or “the”. Different spellings that match produce
`INVALID_POLICY` with both spellings and their paths. Identical labels can repeat, including
a group shared by several things. Exit names still have to be unique in their space.

All other strings are nonempty and trimmed. IDs are unique within each list and must identify exactly
one manifest space or actor respectively, including across versions. Pack validation refuses
ambiguous references and invalid routes with `INVALID_POLICY`, and a second policy with
`DUPLICATE_POLICY`. Read a decoded installed resource with `parseVisitorPolicy`.

See the [visitor policy pages](visitor-policy/) for individual declarations.
