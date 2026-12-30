# Object use

## Named uses in living play

List up to 128 `uses` on the visitor policy. Each entry permits one visitor act.

```json
{
  "uses": [
    {
      "name": "scan",
      "before": "Scan the pass",
      "after": "The gate swings open.",
      "targetId": "port.gate",
      "tools": ["port.pass", "port.badge"],
      "held": true,
      "requires": "closed",
      "opens": true
    }
  ]
}
```

Choose a unique lowercase `name` starting with a letter, followed by letters, digits, dots or
hyphens. Built-in act names are reserved. Give a distinct command in `before` and the words
of success in `after`, each up to 500 characters. A look offers the command when possible.

Name one listed thing by `targetId` or the place where the player must stand by `spaceId`.
Omit `tools` for bare hands. Otherwise list the IDs of interchangeable tools within reach.
Set `held` to require the player to carry one. A named use requires sight of the room.
The first available tool in the look answers the phrase. Players can choose another
with its structured action. Set `irreversible` to ask for confirmation and end the
private timeline’s undo window when the act commits.

A thing can require `"requires": "opened"`, `"closed"` or `"marked"`. Set `opens` to open it,
or `takes` to spend a positive whole number of units of its declared amount kind. A use
without either effect still records the act. [State conditions](conditions.md) on opening
or consuming apply, including to partial spending.

Use `{"is":"acted","act":"scan","thing":"port.gate"}` in a game ending or score point.
For [game needs](games.md) set `when` to `{"kind":"use","use":"scan","targetId":"port.gate"}`.
For a place use the space ID as the target in both cases.

## Built-in physical uses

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
