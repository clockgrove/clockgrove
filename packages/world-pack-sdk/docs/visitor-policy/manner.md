# Manner

An entity that is a character may have a `manner`: how it answers visitors
([characters](../../../kernel/docs/characters.md)). Each list is optional, with unique members.

- `wants`: the only things it takes as gifts. Without it, a character in `acceptsGifts` takes any.
- `keeps`: things it never gives up when asked.
- `heeds`: the acts it does when asked, of `go`, `take`, `drop`, `give`, `use`, `light`, `extinguish`, `teach`, `lift`, `leg-up`, `steady` and `hold`. Without it, it
  declines them all. A resident who heeds `hold` can hold a steady way open.
- `declines: {help, line}` gives a resident's own refusal. The nonempty list `help` names
  kinds of help from `lift`, `leg-up`, `steady` and `hold`. This answer takes priority over `heeds`.

`wants` and `keeps` name listed entities or mobility archetypes.

- An entity that is a character may say `unavailable`, at most 500 characters: its own words when it
  cannot answer a [guest](../../../../docs/protocols/guest-talk.md), for instance past the
  owner's budget. Without one it says "I can't talk just now."

## A promise

On a resident in `mobility.acceptsGifts`, add this to `manner` for living play.

```json
{
  "promise": {
    "want": "beacon.hammer",
    "ask": "Bring me the hammer and I'll unlatch the gate.",
    "kept": "The gate is open.",
    "unfasten": "beacon.gate"
  }
}
```

`want` names one entity or mobility archetype. Include it in `wants` if you
restrict gifts. Talk gives the asking line until the resident sees or feels
that gift. They say the kept line aloud then, once, even without a model.
It can open a fastening with that word. Later Talk gives the kept line even
if they part with the gift. A stance raised by the player still takes precedence.
Both lines follow the same length limit as `unavailable`. A resident remembers
fulfilment when moving between places.

Optional `unfasten` names an exit fastening without a key or word. The resident
opens it by hand from the declared side at handover. An open latch needs no
action. On the wrong side or with a broken latch, the resident declines the
exchange and the player keeps the gift. Braces remain in place.

## Required residents

Give each resident a visible, individual entity. This includes the other resident
named in `trusts`, even when they have no manner of their own. The same checks
apply to visitor entities named as stance characters, shop speakers, character
owners or household members. Omit `discoverBy`, `group`, tools, lights, media,
containers, visitor uses, consumption and resources. Residents can travel under
their own power. A visitor must never be able to carry them off.

## Before the story

Each field is optional on a resident's `manner`.

```json
{
  "home": "beacon.hall",
  "knew": [{"question": "Who lit the first lamp?", "answer": "My sister did."}],
  "trusts": [{"resident": "beacon.pilot", "amount": 8000}]
}
```

Give up to 16 distinct questions with answers fit to say aloud. Talk matches the
whole question ignoring case and surrounding whitespace. A raised stance takes
priority, then a matching answer, then the usual promise or conversation.
Trust runs from this resident to another in basis points (0–10000). Set both
directions for mutual trust. Each home names one visitor space. Up to eight
residents can share it. With a deed policy, forcing an exit fastening declared
on the home's side wrongs each resident unless the space has a commons claim.
Residents must still learn what happened.
