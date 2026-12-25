# What characters do of their own accord

A pack gives a character rules of the form "when you perceive this, do that". The rule is an ordinary
[rule](../../domain/docs/rules.md) with a `perception` trigger. It needs no model.

```json
{
  "trigger": {
    "kind": "perception",
    "characterId": "beacon.pilot",
    "sense": "sound",
    "eventType": "visitor.use",
    "aboutId": "beacon.bell"
  },
  "intents": [{
    "commandType": "character.go",
    "commandVersion": 1,
    "payload": {
      "toSpaceId": { "op": "literal", "type": "string", "value": "beacon.tower" },
      "reason": { "op": "literal", "type": "string", "value": "The tower bell is ringing." }
    }
  }]
}
```

The character must be an actor of the pack's [perception](perception.md) policy.

## When a rule runs

`perceivedRuleEvents` (`src/rules/perceived.ts`) turns the perceptions of one command into events the
rules read. The perceptions are the ones the record keeps, so a character never answers what it could
not perceive from where it was, or missed for want of attention.

- `aboutId` names whoever acted or whatever was acted on; `null` is anything.
- A sound from the next room is recorded without its source. A rule may name the source only when the
  perception policy's `knownSounds` says the character knows it, as she knows her own bell. The
  record then keeps it as `recognizedId`: the thing struck, or whoever called. Never the tool.
- What a privacy rule keeps from the character never matches a named thing.
- A character may perceive its own act. `maxDepth` ends a chain.

## What a character can do

| Command | Payload | Refused when |
| --- | --- | --- |
| `character.turn` | `towardId` | the thing is not in the character's room |
| `character.call` | `text`, at most 512 characters | |
| `character.go` | `toSpaceId`, `reason` | no open exit of its room leads there |
| `portal.open`, `portal.close` | `portalId` | the door is not in the character's room |

A rule may name any other catalogued command. Each runs as the character. A character that is gone,
dead or carried is refused them all. `character.go` crosses one room. It uses the ways of the
visitor policy, without closed rooms and ways that take two people. It ends the walk the character is on and records
`character.left`, then `character.arrived`. What it carries goes too; whoever was heading there stops. Others perceive all four `character` events.
Clients cannot submit `character` commands.

## Exchanges

A character stays while a [player](../../../docs/world-and-play.md#player) talks with it. An exchange is world state (`WorldState.exchanges`):

- It opens when the character hears words said to it (`visitor.say` with `actorId`, or
  [guest talk](../../../docs/protocols/guest-talk.md)), or answers the player. The character stops walking.
- While it is open, the character's routine decisions wait.
- Each word between them keeps it open for five more minutes of the player's time.
- It ends when the player leaves the room or the world, when the character dies, when it lapses, or when a rule of the character's
  sends it away with `character.go`. The player is then told the rule's `reason`.

Whispers, emotes and a member's private Talk open none.

[word-budget]: # (510)
