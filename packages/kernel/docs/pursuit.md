# Looking for a visitor

In a living world's visitor policy, give a character a positive integer `pursuitMs` for the
world milliseconds it takes to search one room or cross one exit. The following are entries
in `entities`.

```json
[
  { "id": "watch", "name": "watch", "description": "On patrol.", "pursuitMs": 3000 },
  { "id": "crate", "name": "crate", "description": "Big enough to climb into.", "cover": "in" },
  { "id": "screen", "name": "screen", "description": "Opaque cloth.", "cover": "behind" },
  { "id": "fish", "name": "fish", "description": "A day old.", "smell": true }
]
```

## Taking cover

The joined visitor sends `visitor.sense` with `action: { kind: "hide", target: "crate" }`.
Use the handle on the offered act. The target must be loose and within reach. Its
`cover` says where the visitor hides. It screens them from pursuit by sight until they
move or the cover is gone. Hiding takes the same ten seconds of play as lighting a lamp
unless the pack sets `actLengths.hide`. Hiding leaves the visitor in the room.

A character uses the senses of its body. It can see a burning light in the visitor's
hands even when the visitor hides. It sees the light in that room and wherever the
room's `lights` reaches through uncovered passages. Otherwise
it can see an exposed visitor in the same lit room. It can follow an audible
`visitor.sound` or hear speech and a laden arrival. It can smell something marked
`smell` in the visitor's hands in its own room. The first applicable cue wins. A
character whose sight, hearing or smell the perception policy occludes, turns elsewhere
or gives no full access finds no cue by it.

## The search

An act can start or redirect a search. Each character keeps one trail, including the
last room, sense, source thing if any, visitor and cause. A new cue leaves the pending
deadline alone. At that instant the character tries the first exit of a shortest open
route to the remembered room, in pack exit order. Ordinary character movement checks
the crossing and takes along what the character holds. The character checks again
after each stride. Contact in the room ends the search. Losing contact starts another
from that room. A blocked route or a search of the remembered room without a cue ends
the trail. There is no idle polling.

The events `pursuit.tracked`, `pursuit.found` and `pursuit.lost` carry the reason
and link to the originating act. No answer to a command tells of them. The visitor identity ties a trail to one body.
Hearing a distant sound gives no new identity to a perception rule. Replay applies the
journaled observations and crossings without consulting a model or the pack.
