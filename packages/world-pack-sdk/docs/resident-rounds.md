# Resident rounds

A living world's visitor policy can give a character a walk and things to do along the way.
Rounds follow the world clock. With `own` they continue while players are away.
With `play` they advance with acts. An `either` pack uses the clock chosen at the start.
Set `livingOnly` and `carrying` to true and declare [mobility](visitor-policy/mobility.md).
Add `residentRounds` beside `entities`. Here a courier takes a pin to the pier, leaves it
for a loose bell and brings the bell home. The courier also tries to hand a letter to the keeper.

```json
{
  "residentRounds": [
    {
      "actorId": "port.courier",
      "startSpaceId": "port.hall",
      "intervalMs": 30000,
      "repeat": true,
      "steps": [
        { "kind": "take", "objectId": "port.pin" },
        { "kind": "go", "exit": "outside" },
        { "kind": "swap", "objectId": "port.bell", "leaveId": "port.pin" },
        { "kind": "go", "exit": "inside" },
        { "kind": "drop", "objectId": "port.bell" },
        { "kind": "take", "objectId": "port.letter" },
        { "kind": "give", "objectId": "port.letter", "recipientId": "port.keeper" }
      ]
    }
  ]
}
```

Declare one round per participating character, placed at `startSpaceId` with needs or
a conversation mode. Each step is due one `intervalMs` after the previous one, starting
at world time `intervalMs` or immediately if the clock already reached it. Give a positive safe integer in world milliseconds. Name exits
from the room reached so far. A walk runs once unless `repeat` is true, which requires
a route back to the start.

Name things and recipients by visitor entity id. A swap asks for a loose thing and offers
a different thing already in hand. A gift needs a recipient in `mobility.acceptsGifts`.
The declaration gives no knowledge of where things are and grants no permission to move them.

A round's exit must leave its current room. A decision can supply a reply during a
round, but cannot send the walker elsewhere. A pursuer needs to choose its own route. Residents must be placed, individually
visible, and separate from tools, lights, media, containers and portable or consumable things.
A swap needs two movable things. Dropping a swapped thing lets a player take it home.
A gift the recipient keeps or a permanently banked deposit cannot also supply a
round or a required light. A way requiring a burning thing needs a portable light.
Keep fuel replenishment outside the danger spaces in `playerNeeds.dangers`.

## Attending a plan

Set `attendAtConfidence` to an integer from 1 to 10000 in basis points. For
example, `7500` lets a free resident interrupt the round for a plan they
believe with at least 75% confidence. Without this field the round ignores plans.
The resident follows the earliest qualifying plan, breaking ties by belief id.
Each interval they take one exit along the shortest open way or wait if
blocked or already there. They keep their place in the round through the
planned instant. After that, or when the plan is cancelled or confidence
falls below the threshold, they walk back and resume the pending step.
Existing commitments take priority.

## Striking someone

With `playerNeeds.harmSteps.blow`, a step such as
`{"kind":"strike","objectId":"port.pin"}` uses a thing the resident already
holds. It targets the first living, uncovered player in the room in stable
body order. Darkness, lack of sight and ambiguous personas prevent contact.
A refusal consumes the step without wearing the tool or trying another player.

To aim at another resident instead, set `harmSteps.residents` and name their
visitor entity in `targetId`. They need wellbeing and must be within reach.

## Learning a round

Set `learnFromDrops` to a positive integer, set `repeat` to true and begin the
steps with `{"kind":"inspect"}`. The resident waits until they see visitors put
things down that many times at the starting place. The same visitor can
make all the drops. The first
inspection follows one interval later. Add a walk out and back to have them
return for another look. An inspection also works on a regular round.
It looks for loose things without taking them.
