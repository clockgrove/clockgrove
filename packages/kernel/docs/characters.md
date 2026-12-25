# Characters

A visitor can hand a [character or an animal](../../../docs/world-and-play.md#player) a thing, tend them with one, lead them, or ask them to act.
A character also acts of its [own accord](#rules), and [stays](#exchanges) while a player talks with it.
All of it runs in a town and in a private world, with no model. Everything it turns on is a
[plain fact](../../world-pack-sdk/docs/facts.md) of a thing or a kind of body, or the character's
[`manner`](../../world-pack-sdk/docs/visitors.md#manner) in the visitor policy, never one creature.

## Giving

`give` in a `visitor.mobility` command reaches the characters `acceptsGifts` lists. One whose
`manner` has `wants` takes only those things, and declines another
(`gift-refused`). It holds what it takes, and takes it along when it leaves.

## Tending

`visitor.use` with one of these uses, a held `toolId` and a character's `targetId`:

| `use` | Needs | Does |
| --- | --- | --- |
| `show` | nothing more | Those near perceive it. |
| `feed` | the thing's `food` among the body's `eats`, and hunger | Uses the thing up. Hunger falls by its `feeds`, or 2,000 of 10,000. |
| `lead` | a thing that `serves` as `lead`, a body that is `led: comes` | Puts them on it. |
| `unlead` | that lead, held or not | Lets them go. |
| `bind` | a thing that `serves` as `bandage`, a wound | Uses the thing up and binds the wound. A deeper one opens it. |

Feeding a body with no needs changes only the food. Binding heals nothing by itself.
A pack's condition on the food or bandage being `consumed` is asked first. A receipt leaves out which
lead someone is on.

## Leading

Whoever holds the lead brings the animal through an exit, with all it holds. A kind without `hands`
cannot take a way with `climb`: the move is refused (`will-not-climb`). A kind the mobility policy lists as `anchored` or
`space`, or a binding that denies them `crossSpace`, never leaves its room; one it does not list may.
All that an animal holds or has inside it is asked of the policy as the visitor's own things are. In a
carrying world the way must take each animal's load, and bear everyone's at once. An animal inside
something that stays cannot be led out. A visitor who holds the lead of an animal they have not found
is told only of "what you lead".

## Asking

`visitor.ask` holds a `characterId` and one `action`:

- `{kind:"go", exit}`
- `{kind:"take", objectId}` or `{kind:"drop", objectId}`
- `{kind:"give", objectId, recipient}`
- `{kind:"use", toolId, targetId, use}`, with `strike`, `pry`, `open` or `consume`

The character does only the kinds of act its `manner.heeds` lists, never parts with what `keeps`
lists, and does nothing the world marks irreversible. The act is judged as if the asker did
it with the character's body and hands, under the asker's own permissions. The receipt's `answer` is one of:

- `done`: it is recorded as a `visitor.mobility` or `visitor.use` event whose `asked` names the
  character.
- `later`, with `reason` and the simulation time `at`: it was walking, resting, looking for food or
  water, or in an [exchange](#exchanges) with another player, and was asked to go. It goes when its
  walk ends, else five world minutes later, never before that exchange would lapse.

A no is a refusal with code `declined` and the character's reason. It changes nothing, and the
visitor's authority decision stays an `allow`.

"Later" is a [promise](tell.md#deadline-promises) with a `task`: `social.promised` at once and, at the deadline,
`social.promise-kept`, which moves the character, what it carries and whoever is still on its lead.
The promise expires if it can no longer go: it is inside something that stays, someone who stays
shelters in or is on the way to what it would take, or the world has put something in it or in what
goes with it since, which nobody judged fit to leave. Until then it and those it leads take on
nothing else, no rule sends them away, and visitors put nothing in them.

Whoever crosses, now or later, has their needs settled under the shelter they leave.

## Rules

A pack gives a character ordinary [rules](../../domain/docs/rules.md) of the form "when you perceive
this, do that", with a `perception` trigger.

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

### When a rule runs

`perceivedRuleEvents` (`src/rules/perceived.ts`) turns the perceptions of one command into events the
rules read. A character never answers what it could not perceive from where it was, or missed for want
of attention.

- `aboutId` names whoever acted or whatever was acted on, such as a character that was
  [asked](#asking) to use something or was [tended](#tending); `null` is anything.
- A sound from the next room is recorded without its source. A rule may name it only when the
  perception policy's `knownSounds` says the character knows it. The
  record then keeps it as `recognizedId`: the thing struck, or whoever called. Never the tool.
- What a privacy rule keeps from the character never matches a named thing.
- A character may perceive its own act. `maxDepth` ends a chain.

### What a rule can have it do

| Command | Payload | Refused when |
| --- | --- | --- |
| `character.turn` | `towardId` | the thing is not in the character's room |
| `character.call` | `text`, at most 512 characters | |
| `character.go` | `toSpaceId`, `reason` | no open exit of its room leads there; it is on a lead or has promised to go; it, or whoever it leads, cannot take the way ([leading](#leading)), or something they take may not leave the room under the mobility policy |
| `portal.open`, `portal.close` | `portalId` | the door is not in the character's room |

A rule may name any other catalogued command. Each runs as the character. A gone, dead or carried character is refused them all. `character.go` crosses one room by the ways of the
visitor policy, without closed rooms and ways that take two people. It ends the walk the character is
on and records `character.left`, then `character.arrived`. What it holds and whoever it leads go too
(`along`); whoever was heading there stops. Others perceive all four `character` events.
Clients cannot submit `character` commands.

## Exchanges

A character stays while a [player](../../../docs/world-and-play.md#player) talks with it. `WorldState.exchanges` holds each exchange:

- It opens when the character hears words said to it (`visitor.say` with `actorId`, or
  [guest talk](../../../docs/protocols/guest-talk.md)), or answers the player. The character stops walking.
- While it is open, the character's routine decisions wait.
- Each word between them keeps it open for five more minutes of the player's time.
- It ends when the player leaves the room or the world or [asks](#asking) the character to go, when the
  character dies, or when it lapses.
- It is broken off when the character goes by its own rule, keeps a promise to go, or is led away. The
  player is told why: the rule's `reason`, its promise or the lead.

Whispers, emotes and a member's private Talk open none.

[word-budget]: # (1236)
