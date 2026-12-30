# Tell

The `social.tell` version 1 world command takes `recipientId`, `subjectId`, and a belief
`relation`, with a `placeId` exactly when the relation is [`is-at`](belief-acts.md#the-belief). The sender is the effective actor of an authorized actor proposal. Both actors must be
active within the same space and frame. The recipient must be within the world behavior perception
range, or at the speaker's position when the pack declares no range. The subject must be active.
The relation may instead be a kind of deed, with a `deed` member and a deed ID for its subject
([deeds](deeds.md#telling)): the deed may be false or its things gone, but not yet to come.

The journal's `social.told` event records the statement. Its only potential cognitive observer is the
recipient, who needs full perception and attention to form a private `hearsay` episode and
`testimony` belief revision. The view still respects the world's modality, occlusion and privacy
policy. The statement leaves the subject's physical state unchanged.

Confidence is `floor(base × trust / 10000)`. The base is `testimonyConfidence` from the [belief policy](beliefs.md#the-policy-resource),
capped by the speaker's confidence in the same proposition when their belief is hearsay or a [guess](guesses.md).
Trust is the recipient's directed trust toward the speaker at the statement's simulation time,
with `strangerTrust` from the [relationship policy](relationships.md#the-policy-resource) when no edge exists. A zero weight forms no belief.
A stronger statement can replace a weaker hearsay belief or guess. Further testimony leaves firsthand
beliefs intact. An actor that later gains firsthand evidence revises from that episode under the
ordinary reinforcement and weakening rules.

## Teach

`social.teach` version 1 uses the Tell claim plus `topic`, `learningGoal`, and `evidence`
(an array of cited event IDs). Text and IDs are nonempty, trimmed, and at most 512 characters;
evidence contains 1–32 IDs. These are attributed citations, not verified firsthand observations.
The same active-recipient, distance, subject, channel and attention checks apply.
The `social.taught` journal event records the instruction under `public_scene`. Only the recipient can form a
private testimony belief, with the same trust weighting as Tell.

The 512-character bound follows Tell command identifiers; the 32-citation bound keeps one instruction finite.

## Demonstrate

An actor submits `social.demonstrate` version 1 with `recipientId`, `objectId`, and
`kind` (`food` or `water`). The actor consumes one unit through the ordinary resource
command at the holder’s current position. The subsequent `social.demonstrated` event names
the physical kernel event. Its journal `causationId` identifies the committed consumption.
A fully informed recipient who witnesses the action can form a firsthand episode
and belief about the holder. Distance, attention and privacy determine what the
recipient perceives. The physical consumption still happens when the recipient misses it.

## Lead

An actor offers an embodied route using `social.lead` version 1 with `recipientId`
and `destinationId`. Both actors must be active and within the pack's social range.
Each keeps its own movement authority and ordinary planner preconditions. A walker
may invite someone along its current route to the same destination. A stationary
actor under a utility policy must have already selected a compatible seek to start
walking. An incompatible or unreachable route is refused before any events commit.

Only the named recipient can accept, using its own actor command with `guideId`
and the original `invitationId`. The original full private perception must identify
that guide and recipient, and the guide must still be on the same active route.
The recipient starts or continues its own legal route to the destination. A missed,
reduced-detail or unanswered offer leaves the recipient's movement untouched.
No shelter or resource belief is inferred from a route invitation. Usual firsthand
observations at arrival retain their existing rules.

## Social choices

`social.invite` version 1 takes `recipientId` and `destinationId`: it offers the same
route as Lead and emits `social.lead-offered`. `social.follow` takes `guideId` and
`invitationId` and accepts that fully witnessed invitation through the existing
Lead movement checks. The two forms of `social.lead` remain available.

`social.refuse` takes `guideId`, `invitationId`, and `reason`. Only the intended
recipient with a full private perception of the invitation may refuse it, while
the guide remains on that route. `social.refused` records those fields and actor
attribution without moving either actor. Refusal does not consume the invitation;
subsequent choices are separate commands. The reason follows the existing social
identifier bound: nonempty, trimmed, at most 512 characters, without U+0000.

`social.wait` takes only `schemaVersion: 1`. It records an active stationary
actor's choice as `social.waited`, without a timer or movement change. An actor
already moving receives a typed `precondition-failed` refusal. All choices use
the ordinary command authorization, revision and retry boundary.

## Choosing a teaching action

The library entry `executeTeachingChoice(input, choice, options)` selects and executes one existing
command. Supply a command-form `WorldKernelInput` with version 1 and a `TeachingChoiceInput`:
`recipientId`, one to four distinct `TeachingCandidate` values (`type`, `payload`), and optional
owner-settled private relationship `policy` and `history`. Each candidate names that recipient.
The candidates propose actions; they grant no authority or guarantee physical feasibility.

The teacher is the input's effective actor. Its canonical Personality chooses a preferred action:
communication styles `tell`, `teach`, `demonstrate`, and `lead` select that mode. Otherwise the first
matching trait in `patient`, `hands-on`, `guiding` selects Teach, Demonstrate, Lead respectively.
An absent or unrecognized Personality prefers Tell. Place preferences and aversions do not select
communication modes.

Trust is the recipient's directed trust toward the teacher, using the latest applicable revision
at the state's simulation time, before the new command's first event revision. Future evidence is
ignored. Relationship opt-out/default and decay follow testimony's policy. Below 5000, direct
evidence is preferred: Demonstrate, then Lead, then the Personality preference. The 5000 choice
threshold is the default relationship policy's stranger trust, a deterministic choice convention,
not a permission. At or above it, Personality preference comes first. Remaining candidates fall
back in Tell, Teach, Demonstrate, Lead order; supplied array order has no effect.

The result contains a `choice` trace (actor, recipient, trust, preferred and selected mode) and the
ordinary kernel `outcome`. Empty, duplicate or mismatched candidates return `invalid-input` with a
null trace. Only the selected command executes; a physical refusal is returned without trying
another candidate. The command's identity, version, expected revision, scope and attribution stay
unchanged. No new grant, persisted record, retry, schedule, provider call or random draw is added.
Tell and Teach still produce attributed testimony through the ordinary cognition fold; selecting
them never upgrades a statement to firsthand evidence.


## Deadline promises

`social.promise@1` accepts `{schemaVersion:1, recipientId, text, deadline}`. The deadline is a future
signed-64-bit [simulation millisecond](../../../docs/world-and-play.md#time) bigint; text is trimmed, nonempty, NUL-free, well-formed Unicode
of at most 512 characters. An active actor may promise another active actor.
`social.promised` records the command ID as `promiseId`, both actors, text, creation time and deadline.
Pending promises are optional canonical world state, isolated by timeline and covered by replay.

`social.promise-keep@1` and `social.promise-break@1` accept `{schemaVersion:1, promiseId}`. Only the
promisor may declare either outcome, before the deadline. These are attributed declarations, not
proof that a physical task was performed. They emit `social.promise-kept` or `social.promise-broken`.
An unresolved promise emits `social.promise-expired` exactly at its deadline during ordinary advance,
including bounded catch-up and worlds without environment systems. Every outcome carries the original
promise fact, is terminal, and removes its pending projection; the journal retains its evidence.

A promise a character makes when [asked to go somewhere](characters.md#asking) has a `task`. The world
itself keeps it, moving the promisor exactly at the deadline, or expires it; `social.promise-keep` is
refused for it.

Actor proposals use pack-declared world.command capability types. The proposal deadline is a canonical
decimal string converted to bigint by the actor command builder. Raw runtime envelopes reserve these
commands so callers cannot impersonate an actor. Runtime outcomes cite the creation journal event.
The existing partition deadline projection includes pending promises, so durable due-work wakes at the
deadline without requiring an actor decision or a new queue. Delivery policy is unchanged.

## News of plans

A visitor can say or whisper `Plan: Ada | light the beacon | beacon.gallery | 60000`.
Use a person's name, an activity, the destination space ID and an absolute simulation
time in safe integer milliseconds, separated by bars. The whole line follows ordinary
speech limits. Only full hearing gives evidence. Use the same four fields with
`Cancelled:`, or with `Happened:` or `Missed:` once the time arrives. These are
reports, never commands to the named person or proof of an act.

A `plan` testimony belief holds those fields, status and the immediate teller.
`planIdOf` identifies the four fields across tellings. A resident's `social.tell`
needs that subject ID and its matching current claim in `plan`, without teller ID.
It cannot introduce a report. The deed policy's `tell` choice shares a useful
report at a meeting from the beliefs held before the command. As with other
testimony the listener's trust scales confidence at each hop. A terminal report
closes the plan even if an older invitation is repeated.

[Resident rounds](../../world-pack-sdk/docs/resident-rounds.md) can act on this news.
[Guest talk](../../../docs/protocols/guest-talk.md) answers questions from the
speaker's admitted beliefs. Elapsed time never establishes success or failure.
