# Guest talk

`POST /v1/runtime/guests/talk` (`version`, scope, `actorId`, `messageId`, `text`) lets a [player](../world-and-play.md#player)
speak aloud with a resident. The usual `visitor.say` moderation and personal-details checks apply.
The resident [stays](../../packages/kernel/docs/characters.md#exchanges) for one Talk turn with that guest alone.
Only this route submits `visitor.answer`, journaled as `VisitorSpeech` with `speakerActorId` and spoken
`sources`. Anyone hearing either line perceives it and residents remember it.

Membership authorizes the place. Both must share a room. Outside the membership room,
the player's journaled line naming the resident as witness admits their session, with an account or as a guest.

The resident is told that anyone near can hear. An `x-correlation-id` not in the
[generated form](personal-details.md#the-doors) is replaced.

The turn holds `world.command` alone, under the pack's actor-command policy. The answer is
`{version,said,referral?,reply,code?,act?,reason?,disclosure?}`:

- `reply` is `{actorId,text,sources?}`, or null with a `reason` when the resident did not hear or answer.
- `referral` is `{text,resource}`, the world's [crisis referral](conversations.md#crisis-referral), when the words say
  that the person means to harm themselves. Show both at once, whatever `reply` holds. Nobody near hears it.
- `sources` is [how the resident knows](answer-grounding.md#how-a-speaker-knows) what it said, without the `record`.
- When an operator [muted](context-assembly.md#operator-mute) the resident or the conversation, or
  [sanctioned](conversation-fibers.md#sanctions) the guest, no line is spoken for the resident: `reply` is null, with the refusal's `code` and a
  `reason`. A warning is told this way.
- `said` is null when the personal-details check cannot run and no other player would hear.
  The guest's words are dropped and the resident gives its `unavailable` line alone.
  With another player listening, the words are held for retry.
- `act.status` is `done`, or `declined` with the world's `reason` when it names no internal ID.

Past a usage budget, with models off or on any other refusal, `reply.text` is the resident's
[`unavailable`](../../packages/world-pack-sdk/docs/visitor-policy/manner.md) line and the guest is told no cause.
The owner's `model_attempt` step records a model answer or why the author's line was used
(models off, budget spent, call failed or answer not allowed). Without a turn, the resident's
answer keeps the reason in the authority decision's private `referee.talk` evidence.
A `503` `turn_interrupted` is retriable: the same `messageId` resumes the talk and says neither line twice.

With a deed policy, a resident that holds a wrong against the guest it sees
[turns them away or asks about it](../../packages/kernel/docs/deeds.md#requests-for-help). A refusal
replaces every other answer. A question comes before its promise and `unavailable` lines, after what
it knows. A model is told the same, without a name. A crisis referral ignores regard.

Words that raise a subject the resident's pack [declares and it knows of](../../packages/kernel/docs/stances.md)
get its author's line, models on or off.

“What is coming up?” asks for the next plan. “How did it go?” asks for the latest
past plan or cancellation. “What is coming up for Ada?” and “How did market go?”
narrow the question to a person or activity. The resident speaks from its own current
beliefs admitted for this turn and identifies the report as hearsay. Times are simulation
milliseconds. A passed date leaves the outcome unknown until someone reports what happened.

Speech recall searches the newest 512 heard lines by words and place, including in members' Talk.

A [sound](visitor-anchors.md#sounds) aimed at a resident is answered the same way: the first line is
the sound, and the turn gets the server's words for it.

Over `/mcp` a player calls [`play_act`](mcp/play/play_act.md) with the act `talk`, for a character the look lists in
`residents`. A `pending` answer carries the `talkId` to send again with the same words. Players read
the answer as `speech` by an `inhabitant`; the [perception feed](perception-feed.md) gives a signed-in
visitor a description that names the resident. A member's Talk stays
[private](conversations.md#talk-and-say).
