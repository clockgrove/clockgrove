# Player body transitions

These kernel functions implement the [player needs declaration](../../world-pack-sdk/docs/player-needs.md).
The command adopter supplies the validated map to `placeBody` on join. Without it the body has no
needs. Each new body starts fed, dry and at full health. Movement preserves needs. A body out of
play drops clothing and skips elapsed time until return. Live and following bodies stay exposed.

Fold `settlePlayerNeeds` with the old and newly advanced state and the causal event, before changing
position, clothing, possession or fire. Use the same fold on replay. The resident wellbeing system
integrates the elapsed interval, including weather changes and comfort crossings. Urgent hunger,
urgent thirst or work awaiting rest makes a player tired. Wet discomfort without warmth means cold.
A worn, held garment or an exposed fire in the room gives full protection, using the resident drying
rate. Only declared clothing can be worn. Giving it up removes it.

[word-budget]: # (155)

## Harm and care

Critical health leaves illness until treated. A body at zero health is still alive. Record an injury
only under a game's harm rule and the affected player's journaled agreement. Lasting injury and death
require the affected player to act and agree. Fatal acts and unagreed lasting injuries warn without
changing state. Confirming the matching locked warning agrees only for that player and step.
Treatment clears illness and reversible injury. It supplies neither food nor water.

The latest cause of each current condition and the last treatment stay on the body. History belongs
to the journal. Sight in the same lit room reveals signs. Only the declared know-how reveals causes.

[word-budget]: # (120)

## Timed danger and recovery

Pass the declared dangers to the elapsed fold. Exposure in world milliseconds stops growing at the
fatal threshold. Moving away or going out of play clears it. For each adjacent pair of placements
or elapsed states, give only that player the texts from `playerDangerWarnings`, in order. Entry
includes zero. A single long advance can cross every warning and reduce health to zero, but cannot
confirm a death.

For a setback supply the resolved wake frame to care and retain it and the rule for replay. Both
are bound to the warning. Confirmation releases lifts, ends standing orders and removes cover.
Selected possessions stay at the fall with their contents, even inside a retained bag.
Detach them before moving the retained roots. Extinguishing affects lights and unsealed
material fires on both sides of the split. The same body wakes with full health less the
cost, keeping other needs and conditions. Without a setback the dead body remains where it fell.

Only full sight before recovery identifies the fallen player. Active cover screens them.
The care fact records the room and resident witnesses for private perception replay. A
resident who sees the fall remembers the player in a direct episode. A wake in another
place produces no separate sight or sound of leaving.

[word-budget]: # (159)

## Personal readings and relief

The body keeps the latest entry or exit for each line in elapsed vitals. A condition reading
reports these as `thresholds`, with `at` in world milliseconds as decimal text. Hunger and thirst
use the urgent lines, wetness the wet and discomfort lines, health the critical line and zero.
Cold follows discomfort while unprotected, including changes of warmth without elapsed time.
Illness starts at the first critical crossing and persists until treatment. Injury begins with
the first wound. Their lines are `cold`, `ill` and `hurt`. No other player's reading includes these private numbers.

A serving uses the utility policy's relief per unit, defaulting to the plain feeding amount
for both food and water. Rest uses elapsed time like any other wait. Declared [work relief](../../domain/docs/people.md#tiredness) also shortens the work deadline after a meal or warm rest.

## External harm

Use `chooseHarm` with the authenticated visitor. Agreement belongs to one body
and covers the current steps and setback. It survives local movement and
absence. Leaving clears it. Withdrawal takes effect immediately.

Supply `settleHarm` the complete partition and the wellbeing critical line.
Check reach and tool use before submitting a blow. A fall or collapse reaches
the landing room. Compare adjacent water states at each movement and rise.
Charge only new exposure and each declared battle's losers. Residents with
wellbeing participate when enabled.

Every living player placed here must agree before anyone loses health, a resident
included. With no player here, residents' own blows land. Water that reaches only
residents rises without the injury until everyone agrees.
A live or following victim must also agree to harm while away. Reject the
whole act on refusal. Zero still requires personal fatal confirmation.
Keep changes private and project identities only through recognition.

[word-budget]: # (127)
