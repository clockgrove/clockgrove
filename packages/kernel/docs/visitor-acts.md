# What a visitor does with a thing

How characters perceive a visitor handling things, and how a [perception rule](characters.md#rules)
tells one act from another.

A character near sees every one of these, wherever a visitor standing there would. Nobody hears them, and
nobody sees them in the dark: what counts is the light the act leaves. What a character does because a
visitor [asked](characters.md#asking) counts alike, as its own.

| `act` | What was done |
| --- | --- |
| `gave`, `took`, `returned` | the [deed](deeds.md) of that name |
| `claimed` | claimed within reach |
| `picked-up` | taken up, or out of a container |
| `put-down` | set down; also by one who leaves the world |
| `put-away` | put into a container |

The last three are of what is nobody's, or was already the visitor's to handle. A thing gets one of these
names by one act, so a taking is not also a `picked-up`. A bag that is nobody's with another's cup in it
is `picked-up`, and the cup `took`.

## In a rule

```json
{
  "kind": "perception",
  "characterId": "beacon.master",
  "sense": "sight",
  "eventType": "visitor.mobility",
  "aboutId": "beacon.master",
  "act": "gave"
}
```

- `aboutId` is what that act was done to: the thing, its owner or receiver, or the container it went into
  or came out of. It is never who did it, so this rule is about a gift to the keeper, not one from it.
- `eventType` is `visitor.mobility`, `visitor.commons` (claims and amounts) or `visitor.use` (feeding,
  bandaging and using up). `sense` is `sight`. Any other is refused at `rule.trigger.act`.
- Seen unclearly, an act tells its kind and nothing it was done to, nor what went along inside.
- Without `act`, a rule answers all of them.

## Amounts

Part of an [amount](../../domain/docs/amounts.md) counts as a whole thing does, and is also about the
amount it was divided from, as is putting something in with that part. Putting all of one in with another
is `picked-up` when that brings it into the visitor's hands and `put-down` when it leaves them. Dividing
an amount, making something of it and handing over a trade both sides agreed to are none of these acts.

## What is kept

The act's own event keeps its `deeds`, and as `did` an act that is none, each with whether the room was
lit, so a replay perceives the same. Each character has one perception of it. A witnessed move of a thing
forms an episode even when it did no deed. Reduced sight keeps the act alone. Full sight
of the visitor and the handling keeps visible names. Only deeds form beliefs.

A resident can also remember fastening or forcing a door, bracing it, pouring,
holding one thing to another, using a tool and missing a test of skill. The
memory keeps the visible tool and target as they appeared then. A brace is one
act even though it puts the tool down. A listener who saw the use keeps its visual details
alongside the sound that rules can answer. A sound alone gives no visual description of the visitor or tool.
Rules about either object can withhold the episode even when its name was hidden.
