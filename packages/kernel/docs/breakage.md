# Breakage in a living world

`decideDamage` decides one visitor event on a locked world and its possessions. Pass the map and
initiating event id. Removed supports retain their standing position. A hit or mend
needs a held tool and distinct reachable things. Pickup, drop and placement go through the ordinary mobility
decision. Commit the result only on success. In a shared world supply the map with ownership and
consent installed. The entire cascade needs permission, including each counted tool use, the
material spent and the part a fall strikes. Bodies are protected unless the pack declares harm steps.
Count extra falls from burning supports before they burn through.

[word-budget]: # (103)

## Contact with bodies

With [harm steps](player-needs.md), send a `visitor.use` action of kind `strike` with a
held `toolId` and the unique other player’s visible persona as `targetId`. Use `hit`
for a resident. A physical drop lands once even when intact. Each collapsing part
lands in its destination room. Check the whole partition before committing any
wear, movement or injury. Keep injuries private in the initiating damage record,
including the critical line for replay. Only personal fatal care can confirm death.

[word-budget]: # (86)

## Groups and stores

An [amount](../../domain/docs/amounts.md) an act made, or one of a declared kind without a `mass`
fact, is its units: `isAmount`. Anything else with a `resource` stores it.
Damage to a holder of a custom kind records `damage.holder` so replay can distinguish it from wear on the
units without pack facts. A divided part inherits unit wear but no tool use count.

- A blow or wear meets one unit. It breaks into pieces, or lies apart cracked (`made` on the change),
  and the rest stay a group. A fall or a load meets them all.
- Pieces never take the broken thing's own kind. The first takes its stores.
- Structures and containers weigh every unit and store.
- Each piece of a made thing records it as `whole`. `mend` one piece, not a heap, with another. Once
  none is missing they are that thing again, at its weight. A lone piece that weighs all of it is mended
  with itself. What is `anchored` comes together only on the ground.

[word-budget]: # (177)

## Who chose it

`withoutThing` clears each choice of the thing, each stay in it and each scripted belief about it, and
stops a walk to it. The character chooses at its next decision. A visitor act, or what falls because of
it, first settles the needs of whoever it uncovered.

[word-budget]: # (60)

## State and causes

Pack facts and the physics of things made in play supply mass and material. The rules for
[wear and pieces](../../simulator/docs/breakage.md) and [settling](../../simulator/docs/structures.md)
are shared with the private engine. A living thing records its latest cause on the entity. Each
change cites the visitor event and persona. Only a break allocates pieces, at the live mass, with
the owner's rights and claim deadline. A piece has ordinary object containment
with the minimum positive capacity, like a made amount. No container opens on its archetype.
Reserve room for births. Refuse removal of ecology holders and plants.

[word-budget]: # (106)

## Reading the result

`withAmounts` applies `withDamage` after naming amounts to expose live facts and pieces.
For each recorded break or collapse, `perceiveDamage` takes the record's own identity and the states
before and after the event. Check both rooms. Keep each witness’s clearest sight or sound once.

[word-budget]: # (53)

## Living commands

Send `visitor.use` with `action` set to a hit or mend, naming `toolId`, `targetId` and, for
mending, `materialId`. A visible collapse can require confirmation of the same command. The
initiating event carries the changes. Each break and fall also gets
its own observation event with the originating cause and light in both rooms. Replay applies
the recorded changes without consulting today's pack. Genesis reads the pack's
`game.structure` into the world. Ordinary pickup, drop and container moves settle it.

[word-budget]: # (82)

## Placing parts

In a living world, pick up a planned part and drop it at its site, or lift it
together and have a visitor let go there. Residents can take and drop parts
on request and join a lift. A resident independently withdrawing from a lift
leaves the load loose, as does a visitor leaving the world. Setting it down
elsewhere leaves it loose. Placement records the standing position and settles
the structure immediately. A part without support falls and can be placed again
if whole. Picking up a fitted part removes its support.

All planned parts for an interior must stand before anyone can enter by a
passage. Losing a part closes entry again. People inside can still leave.

[word-budget]: # (121)

## Returning one loss

Keep `DamageEffects.losses` private in the initiating event. It captures each unit at impact,
including its former container, ownership and claim deadline. Never take this data from a player.
Give `decideRestore` the outstanding loss or live ash or fallen part id, local possessions,
and relevant things in other places or in transit. Refuse while the original or a piece
is elsewhere. Check authority and confirmation under lock. A preview commits nothing.

A break returns the unit where it broke. Surviving fragments go, even in other hands. Material
already spent stays spent. Use the original container only if still there, loose and able to
take it. Ash returns in its last condition (a cracked or worn chair still so, a mended one mended,
a piece still that piece) but cold, dry and empty. A prop a use broke in place has no loss:
`useCondition.was` keeps its earlier condition, and it gets that back where it now is, with its
claim. A fallen part returns to its standing site only
if the resulting structure settles without a fall. Journal the accepted effect and apply
`replayRestore` without another decision. No clock or exposure step runs during replay.

[word-budget]: # (196)

## Restoration in play

In a living world the starter, or the owner in a town, can use
`play_act` with `{kind: "restore", targetId}` in the room of the loss.
Use the known handle of the original or a visible piece. A visitor who saw the
break can still name the thing after the pieces are spent. Ash and fallen parts
must be in view, as must a prop broken in place. Torn media stay torn. Repeat with the returned `confirm` only after agreement.
A changed scene needs a new preview. Witnesses can read the return with
`play_why` by thing or perceived event.

The visitor policy can set `allowRestore: false`. A game in `games` can set
`restoreCountsAsHelp: true` to mark the restoring player's seat `assisted`
in their own game record, without changing the score.

[word-budget]: # (134)

## Authored harm

A sealed condition refuses marks and breaks from uses and referee rulings.
When a use or ruling breaks an object, pass its id to `settleSupports` even in a
room without supports. Objects with mass and material facts and those made or
damaged physically in play break as in a blow. Props with strike physics alone
stay in place, broken, until they are restored. The first break or fall records the cascade for replay.
