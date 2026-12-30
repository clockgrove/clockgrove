# Object use

An entity can list `toolUses` for actions it can perform as a tool and `targetUses`
for actions it can receive. Each omitted list grants no affordance in that role.
The target's `visitorUses` explicitly permits visitors to perform a subset of
its `targetUses`. Omit it to deny all visitor use, regardless of mobility rights.

Each supplied list must be a nonempty array of distinct strings chosen from
`strike`, `open`, `pry` and `consume`. Invalid declarations fail with `INVALID_POLICY`.
For example, a hammer with `"toolUses": ["strike", "pry"]` can match a desk with
`"targetUses": ["strike", "pry"]` and `"visitorUses": ["strike"]` for a visitor
strike. The desk still denies prying.

A living target may list a subset of `targetUses` in `heldToolUses`. For those
uses the actor must hold the tool. Any tool with the matching `toolUses` can
serve. Other uses still allow a loose tool within reach.

Set `"irreversible": true` on a target to require confirmation for all its
uses, or list a subset of `targetUses` in `irreversibleUses` (for example,
`["consume"]`). Neither grants a use. The referee treats a mark as a strike, and so is a hit.
Eating, drinking or making the last of a thing asks first when it is marked either way for
`consume`, is `protected` or is named in a game's ending or point. A vessel is never used up.
Destruction always requires confirmation. A lethal strike also requires an
irreversible strike target with a living lifecycle entry.

In an ordinary private game, a use that marks or breaks a thing is damage
([breakage](../../../simulator/docs/breakage.md)). A stronger mark counts too: it
needs a claimer's yes and is on record. A thing with `mass` and `material` facts
that a use breaks leaves pieces, like a blow. A thing without them stays broken
in place and can still be put back.
