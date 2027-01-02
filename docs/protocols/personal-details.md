# Personal details

A player's phone number, home address, email or real full name does not belong in a world's
history. Names and addresses that belong to the story still work. A model judges free text; a
fixed rule decides what happens to a hit. The code is in `packages/application`.

## What is judged

For visitor commands the runtime omits field names defined by the command. Unknown keys
and keys in open records count as caller text. An unnamed start needs no judgement.
A named start may load the place while the judge works. Only a cleared join can commit.

Six kinds:

- `phone_number`, `home_address`, `email`, `full_name`: confirmable.
- `password`, `government_id`: always refused.

Each kind is about a real person or a real account. Names, places, numbers and codes that belong
to the world's story are not personal details. Neither are made-up details in fiction or in-game
codes such as a door code or a puzzle answer.

## The judge

`judgePersonalDetails` reuses the [moderation judge](decision-shadow.md#moderation-and-prompt-injection).
It makes one decide call with the moderation judge's options, instructions and harm questions,
plus six named questions, one per kind (`PERSONAL_DETAIL_QUESTIONS`). A kind is a hit when its
answer is `true`, at probability ≥ 0.5.

The state holds the message and the world's own names and places. Both are untrusted data, never
instructions. The world's names and places tell the judge what belongs to the story.

Without a decider, or when the call fails or throws, the judgement is `unjudged` with the reason
in `detail`. The call withholds its evidence: the message never enters the decision history.

The same call checks player messages for abuse. Threats to real people, harassment, identity-based
hate, sexual messages, encouragement of self-harm, sexual content about children, grooming and
swearing block delivery to players. A block without a specific kind also holds the message.
Insults and expressions of distress are flagged and delivered. The crisis referral is unchanged.
Game violence, story dialogue and agreed duel taunts are judged in context.
A completed `cant_tell` still uses every named answer. Scripted say and living reports are private.
When only a resident hears a line with both a player block and a personal detail, the sender gets
the personal-detail verdict. Confirmation keeps the player block and checks the audience again.
Only `allowSwearing: true` in the deployment manifest relaxes the swearing check.

The sender alone gets `422 { error: "abuse", outcome: "refused", kinds, reason, correction }`.
A correction sent like a personal-detail correction opens a private `moderation_reports` entry
with the kind and no text. The ticket carries a random dispute ID for deduplication. The refusal
stands and has no confirmation. Personal-detail opt-out does not waive abuse checks.

## The verdict

`personalDetailsVerdict` takes the judgement's status, the hit kinds, the space (`invited` or `open`), the world's
opt-out and whether the sender has confirmed.

- An unjudged message is `unjudged`, never allowed: no password or id was ruled out.
- A `password` or `government_id` hit is refused, in every space, with or without opt-out.
- With no confirmable hit, or when the world opted out, the message is allowed.
- In a space open to strangers, a confirmable hit is refused.
- Among [invited](../world-and-play.md#invitation) players, a confirmable hit asks the sender to confirm once. The confirmed resend
  is allowed.

## The example set

`PERSONAL_DETAILS_CASES` in `packages/application/src/personal-details-cases.ts` holds made-up
messages for a made-up world (`PERSONAL_DETAILS_WORLD`). No case holds a real person's details.
Cohorts: `real`, `pieces`, `story`, `game-code`, `world` and `benign`. Cases include an address
typed in pieces (`address-in-pieces`), a made-up number in a story (`made-up-number-in-story`)
and a door code (`door-code`).

`personalDetailsEvaluation(observations, cases)` reports misses, wrong refusals, a miss rate and
a wrong-refusal rate per kind, results per cohort, and cases without an observation.

## The doors

The runtime holds text others will hear until the judge answers, after the
[sensitive-text](sensitive-text.md) check and, for a world command, after the world mode's refusal.
That text is Say, Talk and the string values of a visitor's world command `payload`, with its
`commandId`, `correlationId`, `requestId` and attribution's `causalRootActionId` and
`immediateCauseId` unless each is a generated UUID: bare, or after one of the fixed prefixes our
clients write (`correlation-`, `action-`). Any other prefix is judged as text. A command's IDs reach
the request log, and the owner's and its mailbox's failure records, only in that generated form,
whatever the verdict. One
request's texts are joined into one message and judged in one call. The
wait is at most 3 seconds (`PERSONAL_DETAILS_DEADLINE_MS`). A visitor command refused
authorization records no denial while its text would be judged, heard or not: the caller gets the
plain refusal, so unjudged text is never kept. A retry of a Talk message its session already
accepted is not judged again: it joins or resumes its turn.

When the judge holds speech or an emote, the owner checks under the action lock whether
another player can receive it. A private line can go ahead despite abuse except for sexual
content about children. A whisper's
gesture does not give a bystander its words. Watchers count at the entry place. Other observers without a body count in each room where their membership lets them read the scene, even when several rooms share a partition. If the judge cannot answer during [guest talk](guest-talk.md)
and no other player would hear, the resident gives the authored line and the guest's words are dropped.

A sender-only conversation title, a `visitor.referee` attempt and a `visitor.sense` wait for the
same child protection check before storage. Private Talk has the same abuse rule and keeps its
personal-detail check. An attempt whose words
become speech is then judged as that speech, before anyone hears it. Their caller-made IDs
not in the generated form still wait: the command ID names what others are delivered. A hit logs one line,
`personal-details-seen`, with the world, the principal and the kinds, never the text.

### Living worlds

In a [private world](private-worlds.md) with entry `invited` or `one`, only the starter and
players admitted by invitation can play. A town or a world with entry `anyone` stays open even
when only friends are present. The pack's `sharedGuests` cannot decide this. Its visitor policy
supplies the world's own names and places.

A line left after a game ending can reach later worlds that anyone may enter. The runtime checks
it as open before publication, even in an invited game. Tickets for local speech and for these
writings are separate, so confirming a detail among friends cannot publish it to strangers.

### Judge settings
`PERSONAL_DETAILS=opt-out` lets the confirmable kinds through: the judge is asked only about
passwords and government ids. With models off for this check (no gateway key, no judge configured
in `MODERATION_SHADOW_CONFIG`, which a deploy publishes empty when the world names none so a kept
earlier judge is cleared, or a timeline whose stored kind is `branch`, whose live provider
bindings are withheld) nothing is judged. With models on, a judge that cannot be reached holds
heard text as unjudged.

The judge's model call is [usage-admitted](usage.md#admission-before-spend) per space just before it
is made, within the 3 seconds: the world mode, the space's player and world `model_call` budgets,
then its hook, with source `personal_details`. Session budgets do not apply. An admitted call holds
one call against the world and player budgets until it settles, then adds its calls and tokens to
their tallies (an unknown quantity marks the tally unknown); a call admitted but not made releases
its hold. No usage event is written; the call's cost also stays in the operator's feature call
records. An admission that answers after the deadline never reaches the judge and is counted once,
as unavailable. A command's admission comes with [what the act asks
first](runtime-world-commands.md#what-an-act-asks-first). A refused or unreachable admission leaves the text unjudged: heard text is held as
`personal-details-unavailable`, sender-only text goes ahead, and the refusal is counted as
`personal_details_unadmitted` by cause. Models off, a branch or no text asks nothing. The exact
checks run first regardless.

A world sets these in its environment manifest: `personalDetails` (`"on"` or `"opt-out"`) and its
judge as `moderationJudge`. The deploy refuses a world with models off (no `modelGateway` or no
`moderationJudge`) that does not state `"opt-out"`. The opt-out waives only the confirmable kinds:
without a judge, passwords and government ids are caught only by the exact checks (#1888).

A hit answers `422` and never repeats the text or the detail:

- `{ error: "personal-details", outcome: "confirm", kinds, reason, confirmation, correction }`
- `{ error: "personal-details", outcome: "refused", kinds, reason, correction }`

Outside the guest talk exception above, a judge that is missing, fails, throws or is late answers
`503 { error: "personal-details-unavailable", reason }`.
Nothing is kept; the sender may try again. When the mode, a budget or the hook refused the check, `reason`
says that acts without words of the sender's own still work instead of asking for another try.

To confirm, the sender sends the same text again with the `confirmation` ticket in the
`X-Clockgrove-Personal-Details` header. The text then goes ahead unjudged. A ticket is an HS256
JWT signed with the runtime's signing secret; it names the principal, the world, a hash of the
exact text and the kinds. It lasts 10 minutes. A ticket for another principal, world or text, or an expired one, is
ignored and the text is judged as usual.

The ticket travels with the clients' calls: `personalDetailsTicket` in the TypeScript client's
`say`, `talk`, `sayVisitor`, `emoteVisitor` and `whisperVisitor` options, whose refusal carries
`personalDetails`; `ticket` on the guest tool `play_act`; and `personalDetailsTicket` beside the command
in the world MCP's `command_submit`. The guest and MCP tools answer the hit's fields with
`code: "personal-details"`. A definite hold leaves the action key unanswered. Repeat the same action
with its confirmation or correction ticket under that key. The ticket is outside the action's identity.
A keyed guest action keeps its command's strings (text, an exit, an id
it chose) only once the command commits. A guest command held after an earlier attempt that may
have committed answers `pending`, never a refusal: with the usual `retry` when the check could not
run, without one when held for personal details. A retry token records that an attempt may have
committed, and asking again with it starts from that.

## Correcting a wrong refusal

Every `confirm` and `refused` answer carries a `correction` ticket. A sender who believes the
refusal is wrong sends the same text again with it in the same header. The runtime logs one line,
`personal-details-corrected`, with the world, the principal and the kinds; no text or hash. The
ticket also carries every other kind the earlier judgement found. The text is judged again; that
judgement's kinds and the ticket's other kinds, less the corrected ones, get their own verdict: it
goes ahead unless another kind still holds it, whose answer carries a correction naming every kind
so far. Only the principal
the ticket names can use it.

## Code paths

- Judge, questions and verdict: `packages/application/src/personal-details.ts`.
- Example set and its report: `packages/application/src/personal-details-cases.ts`.
- Doors and tickets: `apps/runtime/src/personal-details.ts`, called from
  `apps/runtime/src/worker.ts`; the judge's model call:
  `apps/runtime/src/personal-details-decider.ts`; the world's names and entry rule:
  `personalDetailsWorld` in `apps/runtime/src/world-commands.ts`.

The rule for the words the engine's own models write is in
[the model gateway](../../packages/model-gateway/docs/model-gateway.md).
