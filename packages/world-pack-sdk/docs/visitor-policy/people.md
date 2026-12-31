# Learning and work in a living world

Set these fields directly on the visitor policy.

## Visitor bodies

```json
{
  "playerNeeds": {},
  "bodies": [
    { "id": "traveller" },
    { "id": "boatwright", "needs": ["water"], "mendedBy": "kit", "tiredness": { "limit": 3, "restMs": 60000 } }
  ]
}
```

Give each body a distinct id. The first is the default for arrivals and for
[player starts](../game-starts.md) without a body. Without this list the
default is `visitor`. Use each id as a [fact subject](../facts.md) in the
manifest for hands, strength, reach, senses, height, scripts and mending.
With `playerNeeds`, bodies need both food and water by default. List
`"food"`, `"water"`, both or neither (`[]`) in `needs`. Omitted meters
pause. Health, injury and exposure still apply. Set `mendedBy` to the id
of a visitor entity (here `kit`) a caregiver must hold to treat this body.
Treatment leaves the item in hand. Omit it for ordinary treatment.
This differs from the `mends` fact listing materials the player can mend.
Both fields on the body require `playerNeeds`.

A body inherits the policy's tiredness rules. Set `tiredness` to `false` to prevent
fatigue or give it a tiredness rule of its own.

A player sees their own `abilities` in a look. A long reach lets them
take a high way without a leg up. A steady way still needs support.
Each bearer must carry their share with their own hands and strength.
The most recently opened game with an active body assignment takes
precedence. Leaving that seat restores the previous body. Time in a
body without needs does not add hunger or thirst to the previous body.

## Know-how

Omit `knowHow` for no declared lessons or uses gated by them. Otherwise list
1 to 16 lessons. Each has a distinct `id`, a `name` of at most 120
characters, and `opens`: one or more `{ "use", "targetId" }` pairs naming a
use that only someone with this know-how can perform. For a [named use](uses.md),
give its declared thing or space as the target. For built-in uses the pack's
`toolUses`, `targetUses` and `visitorUses` still decide whether the use exists
at all. A use two kinds open takes both, and a referee's mark takes what a
strike on its target takes. Optional `readIn` lists the things a visitor can read it in, here or held, and
optional `workedOutBy` is an event that teaches
it to whoever does it. Living worlds accept the targeted use below or
`"workedOutBy": { "kind": "act", "act": "pickup" }` for a successful act by
its length key or action kind, such as `move`, `pickup` or `eat`. The engine rejects
unknown names. Requesting a group wait counts as `wait` when accepted, even
while others decide. Giving permission alone teaches nothing about waiting. A request
to a character counts as `ask` for the visitor. The requested act belongs to the character.

Set `oneLessonPerRead: true` on a living entity to teach each reader only the first
unknown lesson in declaration order per reading. Otherwise reading teaches all available lessons.

Use `"workedOutBy": { "kind": "sound-stopped", "soundId": "hum" }` or
`sound-returned` for a standing sound. The actor must hear that change.
The lesson names the change kind without identifying the sound's origin.

Living lessons keep their first `source` in `look.knowHow`. The `teaching` field defaults
to `told` or can be `shown` (requires light). Reading gives `read` and practice
gives `worked-out`. The `by` field names the teacher, reading material or act
and any known target. Starting knowledge has no inferred source.
The actor's answer lists newly `learned` lesson IDs.

In a living world, `readsScript` teaches the matching `script` phrase on any
thing. The visitor body's `reads` still lists scripts everyone knows.
Put `script` “harbour hand” and the `writing` on the chair. Keep labels,
descriptions and media free of the answer. A lesson like this teaches the script.

```json
{ "id": "cipher", "name": "harbour hand", "opens": [], "readsScript": "harbour hand", "readIn": ["beacon.desk"] }
```

Examining the chair with sight and literacy or using `read` remembers the
message automatically. Use its id from `look.knowHow` with `teach` to pass
on the words. The listener sees the `writing` with source `told` and gains
no ability to read the script. The first source stays with the lesson.

Optionally name the message with a separate lesson such as
`{ "id": "note", "name": "the chair inscription", "opens": [], "writingIn": "beacon.chair" }`.
Both lesson forms allow empty `opens` and track sources.

Optional `knownBy` lists the characters who
know it when a living world begins. To give a character an origin for that knowledge,
use `"learnedBy": [{"actorId": "beacon.pilot", "cause": "read"}]` on the lesson.
Choose `taught`, `read` or `worked-out`. Name each character once across both lists.
The origin describes earlier learning without implying a particular teacher or book. [People](../../../domain/docs/people.md) says how it is taught there.

```json
{
  "id": "simple-locks",
  "name": "picking a simple lock",
  "opens": [{ "use": "open", "targetId": "beacon.desk" }],
  "readIn": ["beacon.chest"],
  "workedOutBy": { "kind": "use", "use": "pry", "targetId": "beacon.chest" }
}
```

Know-how is held or not, with the cause that gave it: taught, read, or worked
out by doing. Doing a thing again, or any number of times, adds nothing. No
attribute or know-how can be bought: a purchase grants only a thing
([usage events](../../../../docs/protocols/usage.md#purchase-grants)).

## Tiredness

Omit `tiredness` and nobody tires. Set `limit` to 1 to 8 acts and `restMs`
to a positive whole number of world milliseconds per act, at most a week.
For example, `"tiredness": { "limit": 3, "restMs": 3600000 }` allows three
acts before the worker must rest. An hour of [world time](../../../../docs/world-and-play.md#time)
clears one act of [work](../../../domain/docs/people.md#tiredness).
Add `"warm": ["beacon.hall"]` to clear outstanding work on an approved
play-clock wait there. Add `"easeOnEat": true` to subtract one `restMs` per
food serving. The eater gets relief through care, consuming food with a tool,
or being fed. A consume target counts as food by resource kind, food fact or
edible amount kind. Drinking gives no such relief. A pack enabling this rule
must provide a way to eat.

On a play clock, explicit `rest` reports “Nothing here tires you.” without
`tiredness` or “You are not tired.” at zero. Neither advances time unless
the player requests a timed break with `playerNeeds` enabled. That break
still passes time for care and returns the explanation in `restReason`.
Ordinary waits and sleep remain available regardless of fatigue.
