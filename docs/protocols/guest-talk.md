# Guest talk

`POST /v1/runtime/guests/talk` (`version`, scope, `actorId`, `messageId`, `text`) lets a [player](../world-and-play.md#player)
talk with a resident aloud. Its words are an ordinary `visitor.say`, under the same moderation and
personal-details checks. The resident then takes one Talk turn in a session it shares with that
guest alone. Its answer is journaled as `VisitorSpeech` with `speakerActorId`, so whoever could hear
either line perceives it, and residents remember it. Its `sources` are
those said aloud. The resident
[stays](../../packages/kernel/docs/characters.md#exchanges) until the talk is done. Only this route submits that `visitor.answer`.

Membership authorizes the place. The guest's body and the resident must be in the
same room there. When the room differs from the membership, the guest's own
journaled line naming the resident as a witness admits their session in the place.

The resident is told that anyone near can hear. An `x-correlation-id` not in the
[generated form](personal-details.md#the-doors) is replaced.

The turn holds `world.command` alone, under the pack's actor-command policy. The answer is
`{version,said,reply,code?,act?,reason?,disclosure?}`:

- `reply` is `{actorId,text,sources?}`, or null with a `reason` when the resident did not hear or answer.
- `sources` is [how the resident knows](answer-grounding.md#how-a-speaker-knows) what it said, without the `record`.
- When an operator [muted](context-assembly.md#operator-mute) the resident or the conversation, or
  [sanctioned](conversation-fibers.md#sanctions) the guest, no line is spoken for the resident: `reply` is null, with the refusal's `code` and a
  `reason`. A warning is told this way.
- `said` is null when a spent budget left the guest's words unjudged for personal details: they are
  neither said nor kept, and the resident gives its `unavailable` line alone.
- `act.status` is `done`, or `declined` with the world's `reason` when it names no internal ID.

Past a usage budget, with models off or on any other refusal, `reply.text` is the resident's
[`unavailable`](../../packages/world-pack-sdk/docs/visitor-policy/manner.md) line and the guest is told no cause.
A `503` `turn_interrupted` is retriable: the same `messageId` resumes the talk and says neither line twice.

Words that raise a subject the resident's pack [declares and it knows of](../../packages/kernel/docs/stances.md)
get its author's line, models on or off.

A memory of heard speech is found by the words heard, among the resident's newest 512 heard lines,
and by where it was heard. This holds for a member's Talk too.

A [sound](visitor-anchors.md#sounds) aimed at a resident is answered the same way: the first line is
the sound, and the turn gets the server's words for it.

Over `/mcp` a player calls [`play_act`](mcp/guest-play.md) with the act `talk`, for a character the look lists in
`residents`. A `pending` answer carries the `talkId` to send again with the same words. Players read
the answer as `speech` by an `inhabitant`; the [perception feed](perception-feed.md) gives a signed-in
visitor a description that names the resident. A member's Talk stays
[private](conversations.md#talk-and-say).

[word-budget]: # (389)
