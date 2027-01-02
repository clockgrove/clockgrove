# Visitor senses

Supply the persona and its timeline’s `VisitorSenses` to `lookAsVisitor`. Use `"public"` for a look without a persona. It shares the world’s flames and no private discoveries. Pass the observer and map to `resolveAnchoredPerception`, or specify why the event needs no visitor light check. Reserve `"map-only"` in `decideVisitorAction` for routes without a world snapshot. A `dark` room blocks
sight unless an exposed burning source is there or its room lists this neighbour in
`lights`. A light in containers shines out while each of them stands open:
by its declared lid, or without one by its archetype, as a shelf does.
A look reports an open lid only for a container with a lid fastening. A shut or barred
container still reads as closed. An unstated sky can show rain but never reads as clear.
A floor cover blocks light through that passage. Light does not propagate again. Pass the current world state with the observer
to `decideVisitorAction`. In darkness it allows a `lit` exit or a previously crossed
passage in either direction, subject to ordinary entry checks. When there is just
one exit each way between two rooms, those exits form a passage. For parallel routes,
set `reverse` on either exit to the corresponding return exit's name. Crossing one
route never teaches a visitor a different route between the same rooms.

`decideVisitorSense` lights or extinguishes a local loose or personally held `light`.
A resident with full sight of the doer and the light remembers lighting it,
putting it out or covering it, including ignition by contact and dousing by pouring.
An open lid leaves a light visible until someone shuts it. Judge sight on the lit
side of the change. A resident acting on request or taking a turn is the doer.
Witnesses remember a visible lamp running low or going out as its fuel is used,
poured away or spent by a recipe.
Private `light-seen` evidence fixes the witnesses for recovery. A physical
placement without an attributed persona names no doer.

Listening, touching, smelling and tasting find local things marked with the matching `discoverBy`.
In the dark, touching also finds every loose ordinary thing in the room, though no people. What the hands found
(`felt`) can be named and used until the visitor leaves the room or someone moves it.
Living looks suggest a search when it would find something, and listening also
when a standing sound is audible. An authored refusal goes in `may.refused`
without the reason or any hidden identity. Trying it gives the sentence.
In darkness a living look lists loose things the visitor found here by touch with
their tactile description. The private discovery records touch because the same
thing can be found by ear. A distinguishable light with a bounded resource reports
its quantity and capacity as `lightLeft` when visible or countable in hand.
A carried light takes precedence for the turn's gauge.

A found condition can override that sense with explicit actions. Free text
requires explicit `referee` permission. A conditioned discovery, mark, break (a tear too),
opening or consumption checks the acting room's darkness and the named sound's
active source and silence rules at the time of the action. Hearing range does
not affect whether a sound exists. A failed condition refuses the entire action
with `state-condition` and the authored sentence.

Record the returned facts and successful crossings with their persona. Fold them with
`replayVisitorSense` from `emptyVisitorSenses`. Keep these canonical facts private.
An undiscovered container hides its contents at every depth, even when open.
Living looks and commands derive `visitorNames` from the same reach and senses. An ID
that also names another visible thing gets a numbered handle. Repeat the act with
that handle to distinguish the two. Names ignore case, extra spaces and a leading
English article. A shorter noun works when no full label matches. Several matches
return the choices in the command receipt without spending a turn.

Use `resolveVisitorTarget` for public names and handles before mobility or use decisions.
Pass the same senses to those decisions. Protected handles use the entity's position
in the installed policy. While lit, indistinguishable members of a `group` show as one entity with the
group's name and its first member's description, and cannot be targeted individually. Private names, IDs and handles of undiscovered
members remain unknown. A thing listed in the senses' `shown` reads as an ordinary thing
in the light, its name and handle included, for every visitor, even a member of a `group`; in the dark it stays hidden from
those who have not found it. A shared private [game](../../../docs/world-and-play.md#game) lists there each hidden thing a visitor
carried out of its seed room while it lies outside it. Public operands can reach contents through open, accessible
containers. Lighting and discovery still require exposed objects.

For `standingSounds`, `audibleStandingSounds` follows outgoing exits through accessible
rooms up to the declared radius. Pass the current world state after the burning spaces
to locate each active `entityId` in its canonical space, including carried and contained
objects. A fixed sound uses its `spaceId`. For a distant sound, append the pack's
`fromByExit` phrase for the first exit on a shortest open route from listener to
source. Ties follow exit order. Without a route or matching phrase, or at the
source, use the description alone.
`standingSoundHeard` gives one sound's description as a listener in a place hears it by
that rule, whether or not it sounds now, or undefined beyond its radius.
`heardStandingSounds` gives the same sounds with each one's description (`sound`, never its id), its `text`,
and, for a source in another room with a route, the first `exit` towards it. Remote sounds also carry `distanceM` for mixing, one metre plus the number of ways on the existing hearing route from source to listener. Local sounds use the mixer default of one metre.

Compare sets of `burningSpaces` immediately before and after each act with
`standingSoundChanges`, supplying the corresponding states as `{ before, after }`.
A sound with `silentWhenLit` falls silent in ambient light or when an exposed source
lights its current room, including via a neighbour's `lights`.
Any flame in a room listed in
`silentWhenBurningIn` silences the sound. Supply post-act listener locations and the
causing command ID. The result gives one fact per change and listener in policy then
persona order. The command owner must journal these facts and deliver only each
listener's own text. Walking into range alone does not change the sound.
Living settlement sets `trackSource` to compare a moving source’s old and new ranges.
A visitor crossing with it or a resident moving with it hears no restart while it
remains audible. A stop uses
the last audible bearing, a return the new one. A broken, consumed, dead or absent
source is silent. Living sources also fall silent at zero quantity or when reduced to ash.
The runtime sets `livingSounds` so listening, looks, examination and sound conditions
use that same rule. Exposed material fires count alongside lamps, including during
contact, pouring and timed spread.

## What is in view

`visitorInView` is the one rule for what a visitor could perceive in a room: active
things there not held by someone else, loose or inside open installed containers at
any depth, never inside a closed one. It returns nothing for an unknown or `denyEntry`
room and leaves darkness and discovery to the caller. Looking shows its loose, unheld
things; public operands, discovery and found media reach through it.

`visibleVisitorMedia` lists, in pack order, the media in view in one room (scope
`{ room }`, so a room named `world` is still one room), or with scope `"world"` in
every room the visitor may enter, each judged by its own darkness for this visitor. A
photograph, film or `needsLight` medium in a dark room is not listed, nor is a grouped
medium in a lit room: looking shows only its group and reaching refuses it with `group`. Undiscovered `discoverBy` media are listed with `noticed: false`. It costs one
pass over the world's entities, the policy's entities and the visitor's discoveries,
whatever the scope. `countListingSteps` counts each record it visits and each Map, Set
or WeakMap read or write, where it happens; the scaling test asserts them exactly.

## Referee proposals

For an unmodelled action, resolve the tool and target from the visitor's public
operands before calling `decideVisitorReferee`. Supply the authoritative pair,
current possessions, visitor anchor and senses, and the journal event ID separately
from the untrusted proposal. A proposal of `{"kind":"nothing"}` or any unsupported
value leaves the state unchanged with a reason. A mark proposal is
`{"kind":"mark","grade":1}` with grade 1, 2 or 3 (the
[visitor use grades](../../../docs/protocols/visitor-anchors.md)). Extra fields
invalidate it.

A permitted strike with this tool on this target sets the maximum grade. The
referee refuses grade 3 when the strike would break the target. It can still
apply a weaker grade that strengthens the existing mark. It cannot
replace a stronger mark or change any other property. Record the resulting
condition and its event ID. Use `replayVisitorReferee` with the recorded physical
transition for replay, without the visitor's private identity or another proposal.

`visitorRefereeChoices` checks each strike outcome separately, including
destruction and lethal blows. It also offers `found` for eligible local hidden
things under opaque references. Recheck the proposal against current facts
with `decideVisitorReferee` or `decideVisitorRefereeFound`. Replay discovery
through the same private sense facts as listening and touching.

## Found media

`decideVisitorMedia` plays a recording, views a photograph or watches a film named
by a public operand. It checks, in order:

1. The target resolves within reach like `light`, or the refusal is returned
   unchanged (`unknown-target`).
2. The entity declares `media` (`not-media`).
3. Its world entity is neither broken nor consumed (`unplayable`).
4. A declared `playerId` is also within reach, neither broken nor consumed
   (`no-player`, naming the player only as the visitor's
   senses show it, otherwise "player"). With `needsPlayer`, any thing another medium
   names as its `playerId` will do.
5. A photograph, a film or a medium with `needsLight` needs light: the room is not
   dark for this visitor (`too-dark`). A recording without `needsLight`, or a photograph
   whose `needsLight` is false, plays in the dark.

Success returns the canonical object ID, the kind, the transcript or description
as `text`, and the `assetId` when declared. For a brought thing it returns the media
item as `mediaId` instead, and no words. `mediaModality` gives `sound` for a
recording and `sight` for a photograph or film. Characters perceive a recorded
`visitor.media` event through `perceiveVisitorUse` with that `type` and
`modality`; a perception at full detail forms an episode.

## Living looks

Personal discoveries distinguish a member from its group across changes of light and holder.
A previously carried hidden thing lying loose is public by sight. The same goes for a find in a visible carrier’s hand or behind only open lids. Seeing it grants no reach into their hands. A direct gift or trade lets the recipient remember and use it later.
In darkness an ungrouped light inside an open container can be named without seeing its parent.
The living look keeps inventory handles and lists each possession in `carried`, with wear and
light as perceived. Carrying worlds give the actual mass borne in `loadGrams`.

## Plants and stores in sight

A revealed plant shows `soil` as dry or wet at the environment's growth threshold, with wetness integrated to the time of the look.
After its first yield, an empty plant also shows `harvest=bare` until it holds food again.
Both are public signs, separate from `growth`.

A resource shows `store` as empty, partly full or full against the smallest declared
resource, rain collector or watering vessel limit. Without a limit it shows empty or
not empty. Exactly half uses the partly full selector and says “half full”. Measured lamps already show this as `fuel`. Closed lids and another's
supplies keep the level private. Secret readings and their source facts stay hidden.
