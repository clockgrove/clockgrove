# Characters

A visitor can hand a [character or an animal](../../../docs/world-and-play.md#player) a thing, tend them with one, lead them, or ask them to act.
A character also acts of its [own accord](#rules), and [stays](#exchanges) while a player talks with it.
All of it runs in towns and private worlds, with no model. It turns on
[plain facts](../../world-pack-sdk/docs/facts.md) of a thing or a kind of body, or the character's
[`manner`](../../world-pack-sdk/docs/visitor-policy/manner.md) in the visitor policy, never on one creature.

[word-budget]: # (77)

## Giving

`give` in a `visitor.mobility` command reaches the characters `acceptsGifts` lists. One whose
`manner` has `wants` takes only those things (else `gift-refused`). It holds what it takes, and takes
it along when it leaves. A no to part of an [amount](../../domain/docs/amounts.md) divides nothing;
`wants` admits the part by its archetype.

[word-budget]: # (51)

## Tending

`visitor.use` with one of these uses, a held `toolId` and a character's `targetId`:

| `use` | Needs | Does |
| --- | --- | --- |
| `show` | nothing more | Those near perceive it. |
| `feed` | the thing's `food` among the body's `eats`, and hunger | Uses the thing up. Hunger falls by its `feeds`, or 2,000 of 10,000. |
| `lead` | a thing that `serves` as `lead`, a body that is `led: comes` | Puts them on it. |
| `unlead` | that lead, held or not | Lets them go. |
| `bind` | a thing that `serves` as `bandage`, a wound | Uses the thing up and binds the wound. A deeper one opens it. |

Of an amount, feeding and binding use up one and record it as `toolLost`, the last with a
`toolCondition` too. A thing's own facts come before its kind's `food`, `feeds` and `serves`. An
amount never serves as a lead.

Feeding a body with no needs changes only the food. Binding heals nothing by itself.
A pack's condition on the food or bandage being `consumed` is asked first. A receipt never says which
lead someone is on.

[word-budget]: # (203)

## Leading

Whoever holds the lead brings the animal through an exit, with all it holds. A kind without `hands`
cannot take a way with `climb` (`will-not-climb`). A kind the mobility policy lists as `anchored` or
`space`, or a binding that denies them `crossSpace`, never leaves its room; one it does not list may.
What an animal holds or has inside it is judged as the visitor's own things are. In a
carrying world the way must take each animal's load, and bear everyone's at once. An animal inside
something that stays cannot be led out. Of an animal they have not found, a visitor is told only
"what you lead".

[word-budget]: # (111)

## Asking

To send one on an errand, see [orders](orders.md).

`visitor.ask` holds a `characterId` and one `action`:

- `{kind:"go", exit}`
- `{kind:"take", objectId}` or `{kind:"drop", objectId}`
- `{kind:"light", objectId}` or `{kind:"extinguish", objectId}` for a loose light here
- `{kind:"give", objectId, recipient}`
- `{kind:"use", toolId, targetId, use}`, with `strike`, `pry`, `open` or `consume`
- `{kind:"teach", knowHow}`: it [teaches](../../domain/docs/people.md#know-how) the asker, as `taught` says

The character does only what its `manner.heeds` lists, never parts with what `keeps`
lists, and does nothing irreversible. The act is judged as the asker's own,
with the character's body and hands. The receipt's `answer` is one of:

- `done`: recorded as a `visitor.mobility`, `visitor.sense` or `visitor.use` event whose `asked` names the character. An
  amount goes whole, and a blow at a group says what it `lost`.
- `later`, with `reason` and the simulation time `at`: it was walking, resting, looking for food or
  water, or in an [exchange](#exchanges) with another player, and was asked to go. It goes when its
  walk ends, else five world minutes later, never before that exchange would lapse.

A no is a refusal (`declined`) with the character's reason. The visitor's authority decision
stays an `allow`.

"Later" is a [promise](tell.md#deadline-promises) with a `task`: `social.promised` at once and, at the deadline,
`social.promise-kept`, which moves the character, what it carries and whoever is still on its lead.
The task remembers the requested exit. Its tracks point that way, unless the way has since
been held shut and the character takes another open way to the same room.
The promise expires if it can no longer go: it is inside something that stays, someone who stays
shelters in or is on the way to what it would take, or the world has since put something in it or in
what goes with it. Until then it and those it leads take on
nothing else, no rule sends them away, and visitors put nothing in them.

Whoever crosses has their needs settled under the shelter they leave.

[word-budget]: # (320)

## Rules

A pack gives a character ordinary [rules](../../domain/docs/rules.md) with a `perception` trigger:
"when you perceive this, do that".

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

The character must be in the pack's [perception](perception.md) policy.

[word-budget]: # (77)

### When a rule runs

`perceivedRuleEvents` (`src/rules/perceived.ts`) turns a command's perceptions into events rules
read. A character never answers what it missed.

- `aboutId` names whoever acted or was acted on: a character [asked](#asking) or
  [tended](#tending), what a sound was seen aimed at, any amount units left or went to, a
  [thing handled](visitor-acts.md) and its owner, receiver or container, if seen; `null` is
  anything. `act` names what a visitor did.
- A sound from the next room is recorded without its source, unless the perception policy's
  `knownSounds` says the character knows it. The record keeps it as `recognizedId`: the thing
  struck or whoever called, never the tool or a deed's parties.
- What privacy or another room hides never matches a named thing.
- A character may perceive its own act. `maxDepth` ends a chain.

[word-budget]: # (135)

### What a rule can have it do

| Command | Payload | Refused when |
| --- | --- | --- |
| `character.turn` | `towardId` | the thing is not in the character's room |
| `character.call` | `text`, at most 512 characters | |
| `character.go` | `toSpaceId`, `reason` | no open exit of its room leads there; it is on a lead or errand, or promised to go; it, or whoever it leads, cannot take the way ([leading](#leading)), or the mobility policy keeps something they take in the room |
| `character.teach`, `character.lift`, `character.let-go` | `knowHow`, `toId`; `objectId`, `personId`; none | the rules of [people](../../domain/docs/people.md) refuse it |
| `portal.open`, `portal.close` | `portalId` | the door is not in the character's room |

Rules may name any catalogued command, each run as the character; a gone, dead or carried one is refused. `character.go` crosses one room by the visitor policy's ways, without closed rooms and ways that take two people. Its walk ends; it records `character.left`, then `character.arrived` or [`place.departed`](../../../docs/protocols/places.md). What it holds and whoever it leads go too
(`along`); whoever was heading there stops. Others perceive all four `character` events.
Clients cannot submit `character` commands.

[word-budget]: # (200)

## Exchanges

A character stays while a [player](../../../docs/world-and-play.md#player) talks with it. `WorldState.exchanges` holds each:

- It opens when the character hears words (`visitor.say` with `actorId`, or
  [guest talk](../../../docs/protocols/guest-talk.md)) or a [sound](../../../docs/protocols/visitor-anchors.md#sounds)
  meant for it, or answers the player. It stops walking.
- Meanwhile its routine decisions wait.
- Each word keeps it open five minutes of the player's time, or [the world's where play moves it](../../../docs/protocols/time-with-play.md).
- It ends when the player leaves the room or world or [asks](#asking) the character to go, or it
  dies or the talk lapses.
- It breaks off when the character goes by its own rule, a promise or an errand, or is led away. The
  player is told why.

Whispers, emotes and members' private Talk open none.

[word-budget]: # (124)
