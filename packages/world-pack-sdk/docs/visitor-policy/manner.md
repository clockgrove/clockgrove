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
