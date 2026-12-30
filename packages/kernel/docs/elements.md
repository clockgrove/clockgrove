# Material transitions

The kernel's `elementRules` compiles material classes, sealed facts, capacities and the initial
state. Both common and pack materials take their element class from the shared table.
Only explicit fire opt-in lets dry fuel catch. An unknown material has no absorption or
burn rate. The [turn game](../../simulator/docs/private-game.md#fire-water-heat-and-cold)
passes its placement, protection and damage checks to `stepElements` and keeps its turn timing.

## World time

`actOnElements` applies a validated hold or pour immediately. It does not advance the clock,
spread fire or consume fuel. A pour fills available capacity first. The remainder spills, grouped
by place and substance. The physical header retains the pack's `amounts.pours` declarations
for replay. On contact, `wets` applies the target's absorption rule. Independently,
`extinguishes` puts out an unsealed fire. Otherwise `burns` feeds an existing unsealed
fire, resetting its elapsed burn intervals while retaining the setter. It cannot ignite a
cold thing. Water wets and quenches, oil feeds fire, and grain does neither by default.
Wetting or combustible pours soak into the ground and make a splash.

`advanceElements` takes one world decision interval. The caller must stop at each deadline and
supply the world at that instant, including any change of weather there. The transition returns
nothing at other times. After a successful step the caller records the deadline as the new
integration time. A bounded continuation resumes from that time.

Positive rain intensity wets exposed things. In dry weather the world's bright light band dries
and warms them, unless the temperature band is cold or freezing. Cold takes heat down one step
toward cold, freezing one step toward frozen. Rain can coincide with cold. A container or a
covered place shields its contents from the sky. A clear or unspecified sky follows the world.
Local rain wets even on bright days. Local sun dries and warms even in cold rain. Standing
water still acts in a covered place. Only classified materials respond to weather or fire.

Rain and immersion quench unsealed fires before heat spreads. A surviving fire heats its neighbours and can ignite a dry fuel in contact. A newly spread fire
waits until the next interval to spread again. Tinder, cloth and wood burn through in one, two
and three intervals, following the turn game's relative fuel lifetimes. The result lists ash,
mass lost and any spilled contents. The caller owns placement, authorization and journal writes.

## Living worlds

Genesis takes each non-character object's material from its fact or, if absent, its
physics. A material fact with an id in the table enables exposure even without a
classification record. Pack material rows, fire, water, sky, heat, wetness or capacity
also enable exposure. A water-sensitive light schedules exposure even without tracked
materials. The timed load includes lit objects so rain can put them out. Physics and classification records alone add no deadlines. The visitor
policy's explicit `fire` enables combustion. The physical header keeps the resulting
rules, current readings, last integrated time and decision interval. Live places and PostgreSQL
include the next exposure in the earliest wake even without actor schedules. A timed load includes those things and their
containers. At each deadline, after weather and before decisions, a single `elements.changed`
event records the new readings, spills and changes. The event advances the integration time
even when the readings are steady. Replay needs no pack lookup.

A carried fire uses the carrier's holder key when it has no setter. In a shared world each
interval checks the setter and carrier against current ownership, including inherited claims,
permissions and open rooms. An anonymous flame has nobody's permission. A protected source
cannot spread or burn down while permission is withheld. Water can still extinguish it.

Burnout leaves dry, charred ash weighing one hundredth of the original mass,
rounded down to at least one gram when known. It gives no light and retains
none of the original uses or writing. Direct contents fall loose at the
outermost holder’s position with their ownership intact. Simultaneous losses
use the same starting containment tree. A lost end releases a tie, and a lost
bar or brace releases what it held. Restoration leaves the spills in place.

## Visitor contact

A joined visitor uses `visitor.commons` with an action of kind `pour` or `hold`. The
`objectId` must be in hand. A pour takes an optional `into` (otherwise the ground).
A hold takes a `targetId`. A hold that changes neither wetness nor heat is refused
as `no-effect`. Lighting a lit lamp or extinguishing an unlit one is refused as
`light-unchanged`. Refusals spend no play time. Both use reachable public handles. The world checks permission
on both things and takes the flame from the actual light or a burning material. Each
act defaults to the same ten seconds of play time as pickup. Its commons fact records
the resolved contact and setter. Replay applies that contact without consuming an exposure.

The private command answer gives immediate changes in `elementOutcomes`. Sight
can tell a flame, softened wax, amounts transferred and spills. Touch can tell
heat and contents in hand. A listener can hear a splash without seeing what
spilled. Scene replay resolves each witness separately, including the last
lit view before extinction. Interval changes such as burnout reach everyone
who perceives them, including the actor, through the scene feed.
A witness with sight gets a room light change once even when the contact is hidden.
Part of a divided amount keeps the material, dampness, heat and burning of the whole.
Resolve broken pieces by their current individual handles. Record sun and cold
effects before fire spreads. A holder can feel drying, warming and cooling.
Freezing and the loss of visible soaking also show to local witnesses.

## Reading a place and its things

A look gives `elementFacts` by individual public handle or `here`, with the same
words and senses as examination. Sight or hearing tells rain. Sight or touch tells
standing depth, including a moving body's dry mark. Touch in a look without
sight requires the thing in hand.

Touch tells dampness and temperature. Soaking, freezing and softened wax also
show. Burning and charring can be smelled. Sight or touch tells what a vessel
holds or that it is empty. Sight tells the amount and capacity. The compact
`elements` row requires both heat and wetness. Neither form gives the setter
or internal burn counters.

## What reaches a witness

An active, exposed material fire lights its room and the direct neighbours in
`lights`, like a visitor's lamp. A contained flame lights the room of its outermost
holder only while every container around it stands open. Its smoke and crackling
reach that room even through a shut lid. Shallow
or deep standing water counts as a flooded place even without tracked things.
Spilling a measure does not change the water level.

When a hold ignites fuel and at each `elements.changed` boundary the audience resolver checks fire at each
source pose and water at the room origin. Firelight uses sight,
the smell of smoke uses smell, and crackling and splashing use sound. Water is
visible in lit rooms. A fire consumed during that interval still gives
a final impression. A resident hears through an open exit at reduced detail. A visitor
senses the glow, smoke and crackling of a fire through it in full, and hears splashing.
Each sense uses its own range, weather, occlusion, attention and access checks.

Each actor gets at most one perception per event. Only full observations name
cues. A visitor's look lists current `elementCues` and scene replay describes
the event through the visitor's available senses, with or without a perception
policy. No cue names a fuel, its owner or its setter.

A visitor's `fireCues` pair each full cue with the first open local exit toward
its source, omitted for a fire here. Several fires through the same way share
a cue. `waterCues` name the exit of splashing heard from the next room.
Joining starts a fresh impression. Walking resets the comparison for
all fires except those the visitor carries. Each subsequent event reports only
cues new to this observer since the preceding state, including when a fire
moves or a way opens. Looks continue to show all current cues.

## Moving water

Genesis keeps [water marks](../../world-pack-sdk/docs/waters.md) and the initial
sluice setting with the material rules. Each exposure advances a counter per
body. At its boundary sample the new weather or current latch before applying
immersion. The interval event records every resulting ordinal in declaration
order. Replay advances the counters and restores depth from those readings.

A loose wood or wax object rides at the current mark with its contents.
Immovable physics or a fastened tie from any part of the load to something
outside it keeps the load down. A tie inside the load does not. Its
own mass in grams is its cargo allowance. Without a known mass it supports
only an empty load. Unweighed cargo or unconverted measures sink it.
Carrying or putting it down changes its height immediately. Existing movement
and ownership checks still apply. Immersion takes precedence over sunshine.
Above a way's last open mark both faces close
until the water recedes.

## Losing support

Ash cannot hold a load or complete a building. At each exposure, settle burned
supports in fuel order. A soaked standing part under deep water takes one use
of material wear per interval until it breaks. Floating loads are exempt
from wear. Even in shallow moving water, a part afloat or displaced from its
standing place no longer supports a load.
The load lands at the structure, without breaking the drifting support.
Both losses use the same landing, impact and fragment rules as a blow.

A hold checks consent for the resulting cascade, including other supports
already alight. Check again before the support burns through. Name only
visible property and owners. After `elements.changed`, each `structure.damaged`
record identifies the lost support, fire setter when known, and consequence.
The first record per cascade carries its physical changes for replay. Stop a
bounded advance before the whole exposure if it will not fit. Only sight or
sound of a fall or break reaches witnesses, without the setter's identity.

## Agreed injuries

With `harmSteps.deepWater`, moving from dry or shallow ground into deep water
or a rise to deep costs one step. Joining is safe. Remaining deep costs
nothing more, including between places. The departure records prior deep
exposure privately. The receiving place checks the party at the destination
against the health and agreement they brought. A voluntary crossing that
would hurt an unconsenting player is refused. Between places this returns
the whole party with its cargo and existing agreements. A successful move
clears agreement for the new membership after the arrival check. A natural
rise proceeds but withholds the unapproved injury.

With `harmSteps.collapse`, each falling part can injure bodies where it lands.
Check the whole cascade before accepting a support loss. A refused loss
leaves the support standing and the clock running. Both rules use the
[personal agreement and death rules](player-needs.md). Private injury
records follow elapsed health at the same instant. They name the physical
event without identifying a fire setter to a witness.

## Breaks between exposures

A break or last use immediately empties a vessel into the spill at its location.
Fragments take its material, wetness, heat and elapsed burn intervals, without
its capacity. A return retires their readings. The broken vessel returns empty
and unlit, at its heat before ignition. A later break starts from the new readings.

For exposure, use the current carrier or the last person to place the material,
including whoever broke or returned it. Keep the fire setter separately for
permission checks. Placement history alone never puts two things in contact.
