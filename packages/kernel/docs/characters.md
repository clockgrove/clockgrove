# Characters

A visitor can hand a [character or an animal](../../../docs/world-and-play.md#player) a thing, tend them with one, lead them, or ask them to act.
The same rules run in a town and in a private world, with no model. Everything they turn on is a
[plain fact](../../world-pack-sdk/docs/facts.md) of a thing or a kind of body, or the character's
[`manner`](../../world-pack-sdk/docs/visitors.md#manner) in the visitor policy, so nothing is
written for one creature.

## Giving

`give` in a `visitor.mobility` command reaches the characters `acceptsGifts` lists. One whose
`manner` has `wants` takes only those things, and says of another that it does not want it
(`gift-refused`). What it takes is its own: it holds it, and takes it along when it leaves. Part of an
[amount](../../domain/docs/amounts.md) is asked of it in the same way: a no divides nothing. The part is a
new thing, so `wants` admits it by its archetype.

## Tending

`visitor.use` with one of these uses, a held `toolId` and a character's `targetId`:

| `use` | Needs | Does |
| --- | --- | --- |
| `show` | nothing more | Those near perceive it. |
| `feed` | the thing's `food` among the body's `eats`, and hunger | Uses the thing up. Hunger falls by its `feeds`, or 2,000 of 10,000. |
| `lead` | a thing that `serves` as `lead`, a body that is `led: comes` | Puts them on it. |
| `unlead` | that lead, held or not | Lets them go. |
| `bind` | a thing that `serves` as `bandage`, a wound | Uses the thing up and binds the wound. A deeper one opens it. |

Of a thing that comes in an [amount](../../domain/docs/amounts.md), feeding and binding use up one and
record it as `toolLost`, the last one with a `toolCondition` too. Where no fact of the thing says, its kind's `food`, `feeds` or `serves` does,
so a part divided off is still food. An amount never serves as a lead.

A body with no needs can be fed, and only the food changes. Binding heals nothing by itself.
A pack's condition on the food or bandage being `consumed` is asked first. A receipt leaves out which
lead someone is on, since another visitor may not have found it.

## Leading

Whoever holds the lead brings the animal through an exit, with all it holds. A body whose kind has no
`hands` cannot take a way with `climb`: the visitor's move is refused (`will-not-climb`) and they may
let go of the lead, stay, or go another way. A kind the mobility policy lists as `anchored` or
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
lists, and never does what the world marks irreversible. The act is then judged as if the asker did
it with the character's body and hands, under the asker's own permissions, so asking is no way round
a rule. The receipt's `answer` is one of:

- `done`: an amount goes whole, and a blow at a group says what it `lost`. It is recorded as a `visitor.mobility` or `visitor.use` event whose `asked` names the
  character.
- `later`, with `reason` and the simulation time `at`: it was walking, resting, or looking for food
  or water, and was asked to go. It goes when its walk ends, else five world minutes later.

A no is a refusal with code `declined` and the character's reason. It changes nothing, and the
visitor's authority decision stays an `allow`.

"Later" is a [promise](tell.md#deadline-promises) with a `task`: `social.promised` at once and, at the deadline,
`social.promise-kept`, which moves the character, what it carries and whoever is still on its lead.
The promise expires if it can no longer go: it is inside something that stays, someone who stays
shelters in or is on the way to what it would take, or the world has put something in it or in what
goes with it since, which nobody judged fit to leave. Until then it and those it leads take on
nothing else, and visitors put nothing in them.

Whoever crosses, now or later, has their needs settled under the shelter they leave.
