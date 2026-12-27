# Resident rounds

A living world's visitor policy can give a character a walk and things to do along the way.
Set `livingOnly` and `carrying` to true and declare [mobility](visitors.md#object-mobility).
Add `residentRounds` beside `entities`. Here a courier takes a pin to the pier, leaves it
for a loose bell and brings the bell home. The courier also tries to hand a letter to the keeper.

```json
{
  "residentRounds": [
    {
      "actorId": "courier",
      "startSpaceId": "hall",
      "intervalMs": 30000,
      "repeat": true,
      "steps": [
        { "kind": "take", "objectId": "pin" },
        { "kind": "go", "exit": "outside" },
        { "kind": "swap", "objectId": "bell", "leaveId": "pin" },
        { "kind": "go", "exit": "inside" },
        { "kind": "drop", "objectId": "bell" },
        { "kind": "take", "objectId": "letter" },
        { "kind": "give", "objectId": "letter", "recipientId": "keeper" }
      ]
    }
  ]
}
```

Declare one round per participating character, placed at `startSpaceId` with needs or
a conversation mode. Each step is due one `intervalMs` after the previous one, starting
one interval into play. Give a positive safe integer in world milliseconds. Name exits
from the room reached so far. A walk runs once unless `repeat` is true, which requires
a route back to the start.

Name things and recipients by visitor entity id. A swap asks for a loose thing and offers
a different thing already in hand. A gift needs a recipient in `mobility.acceptsGifts`.
The declaration gives no knowledge of where things are and grants no permission to move them.
