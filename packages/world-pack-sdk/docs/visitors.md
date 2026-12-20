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

## Darkness and discovery

Set `dark: true` on a space to block sight without a burning light. Its optional
`lights` list names distinct other spaces reached by outgoing exits. A light burning
here also illuminates those neighbours, with no further spread. Mark an exit
`lit: true` to allow travel in darkness even before a visitor learns the passage.
Unique reciprocal exits pair automatically. For parallel passages, set `reverse`
on either exit to the return exit's name. Each exit can have only one partner.

Set `light: true` on an entity to make it a light source. Set `discoverBy` to
`listen` or `touch` to withhold an individual identity until that visitor finds it.
Give indistinguishable members the same collective `group` name, such as "stones".
In light, requests for one member receive a collective answer. Policies using either
feature reserve the prefixes `visitor-object-` and `visitor-group-` in entity IDs,
names and group names for generated handles. Keep private details out of public prose.

Each `standingSounds` entry has a unique `id`, a `radius` (nonnegative safe integer
counting outgoing exits through accessible spaces), and three visitor texts,
`description`, `stopped` and `returned`. Give exactly one listed source, a fixed
`spaceId` or an `entityId` that moves with the object, including when carried or
placed inside a container.

Set `silentWhenLit: true` to silence a sound whenever the source room is lit,
including by daylight or light from a neighbour. The optional `silentWhenBurningIn`
list names distinct visitor spaces. A burning light in any listed space also
silences the sound.

Use `fromByExit` to map exit names to phrases, for example
`{"north":"from the north","down":"from below"}`. A distant listener hears
the description followed by a space and the phrase for the first exit on a
shortest route toward the source. Exit order breaks ties. Without a matching
phrase or route, listeners hear the description alone.

## Object use

An entity can list `toolUses` for actions it can perform as a tool and `targetUses`
for actions it can receive. Each omitted list grants no affordance in that role.
The target's `visitorUses` explicitly permits visitors to perform a subset of
its `targetUses`. Omit it to deny all visitor use, regardless of mobility rights.

Each supplied list must be a nonempty array of distinct strings chosen from
`strike`, `open`, `pry` and `consume`. Invalid declarations fail with `INVALID_POLICY`.
For example, a hammer with `"toolUses": ["strike", "pry"]` can match a desk with
`"targetUses": ["strike", "pry"]` and `"visitorUses": ["strike"]` for a visitor
strike. The desk still denies prying.

Set `"irreversible": true` on a target to require confirmation for all its
uses, or list a subset of `targetUses` in `irreversibleUses` (for example,
`["consume"]`). Neither grants a use. The referee treats a mark as a strike.
Destruction always requires confirmation. A lethal strike also requires an
irreversible strike target with a living lifecycle entry.

## Event descriptions

Optional `eventPhrasing` lists records with a unique event `type` and plain English `text`.
For example, `{"type":"containment.removed","text":"{actor} drops {target} in {space}."}`
uses the public names above. Use `{actorDescription}`, `{targetDescription}` and
`{spaceDescription}` for the corresponding short descriptions. Other fields and unmatched
braces are invalid. Substitution happens once, so braces in a name remain literal.

Pass the final detail level after privacy checks to `describePerception(policy, event)`.
Reduced descriptions depend only on the modality. At full detail, missing public names
use neutral words. Without a matching phrase the description gives the event type and
participants. To bound repeated substitutions, a caption longer than 4096 UTF-16 code
units falls back to that generic description. If both names cannot fit, keep the
actor’s name if possible, otherwise the target’s, using neutral words for oversized
names. If the type leaves too little room for even neutral words, replace it with
“An event” and apply the same name choices again.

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
