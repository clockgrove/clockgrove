# Visitor anchors

The application accepts `visitor.join` with `{schemaVersion: 1}` and `visitor.move` with
`{schemaVersion: 1, exit: string}` under the authenticated person's world-command grant.
For any player, `visitor.join` may also carry a [public name](mcp/guest-play.md).
The first join records it on the visitor body. A conflicting name is refused under
the entry lock as `name-taken`. Rejoining cannot change it (`name-fixed`).
Over HTTP a member presents the trusted bearer to `/v1/runtime/guests/join` with the scope to check their existing membership. Submit `visitor.join` through the command route. The first successful `/v1/runtime/visitors/state` gives the authored `opening` first. The player’s recap keeps it. The play tools defer this step until they can deliver the combined look and perceptions.
Trusted composition supplies the installed visitor policy and its pack content hash.
The world's live partition remains the journal route, independent of the visitor entry space. The anchor can change without a physical avatar,
a partition migration or a change to the kernel revision.

Where a visitor stands, what they found and the ways they went are their own row of the world's
state (`WorldState.visitors`), keyed by principal, membership and persona. Who holds a thing
(`heldBy`) and whether it burns (`burning`) are facts of the thing. `recordVisitorFacts` writes them
from the act's own events, live and in every replay, so one fingerprint covers them; the revision
counts only physical changes. Every reader takes a visitor from that state.

After receipt lookup the journal checks the live membership and persona under lock, then takes
the visitor's row from the locked state.
An open continuation blocks visitor actions, including on a paused [clock](../world-and-play.md#time). On a running clock
the client command probes for pending boundaries before stamping the transition and receipt
at earned time. This control event changes the visitor's row alone, not the revision.
The journal finalizes the authority decision after evaluating entry under the anchor lock.
A policy refusal records a denial with reason code `entry-denied` and retains the authored
explanation on the receipt. A missing exit is an action error under an allow decision.
Each accepted change records the kernel's join or move fact with the command's attribution
and authority decision. Resuming commits an eventless receipt. An unknown exit or a policy
denial records a rejected receipt with a reason and leaves the anchor untouched.
Replay to an earlier sequence gives the visitors of that moment. It checks payload hashes and
continuity without consulting today's exit map.

A declared resident remembers a witnessed arrival or departure in the room where
they perceived it. Sight gives the visitor's public name or guest label at that
moment, hearing alone gives only footsteps. A departure uses the exit taken.
An arrival uses the paired local way when known, recorded with the transition
so later changes to the map or the visitor's presence cannot change the memory.

## Elapsed needs

A [player needs declaration](../../packages/world-pack-sdk/docs/player-needs.md) marks the join
event. A command in that world first settles earned time through the normal boundary step.
Each kernel event that advances time records the resulting vitals in visitor key order for
placed, living bodies with needs. Replay uses those values even if the pack changes. Clothing,
injury and treatment stay on the body. Open advances resume from the settled body state.
Command receipts, inspection and shared summary inputs omit these replay vitals. A body that left accrues nothing until it rejoins.

## Caring for a body

With player needs enabled, send `visitor.care` with `schemaVersion: 1` and an `action` object.
Its `kind` selects the following fields. A pack can set `actLengths.care`.

- `condition` returns your own needs, warmth, fatigue and fatal risk in the receipt.
- `eat` and `drink` take the `objectId` of held food or water. When hungry or thirsty
  (even below urgency), you use one unit. The event keeps the relief and urgency values for replay.
- `wear` and `remove` take the held garment's `objectId`.
- `observe` and `treat` take a `personaId` identifying one body here. Observation returns visible
  signs in `signs`. Only someone with the declared diagnostic knowledge sees their causes.
- `harm-agreement` sets your own choice for the declared external harm steps. Send
  `choice: "present"` for active play, `"including-away"` to include time stepped out in
  the world, or `"withdraw"` to revoke immediately. Send this directly, even between
  turns. It takes no game time. Changing harm steps, setback or final death requires fresh agreement.
- `injure`, `lasting` and `fatal` affect only your body. They require the game's harm rule and
  `agree: ["harm"]`, adding `"lasting"` or `"fatal"` for that consequence. At zero health,
  `fatal` first returns `confirmation-required`. Repeat with a fresh command ID and the warning's
  command ID in `payload.confirmCommandId`. An intervening event invalidates the warning.
  Without a setback the body stays there, cannot act or rejoin, and nobody waits for its agreement.
  A death ends the offers the player was party to.

In living play, `play_start` and `play_join` include the risk question in `howTo` and
`look.condition.harmQuestion` where external harm is declared. Read it to the player.
Use `play_act` with the exact choice from `look.care` only on their answer. A private
danger item gives the cause, health before and after, and event ID for each injury.

With [timed danger](../../packages/world-pack-sdk/docs/player-needs.md), the exposed player
receives the author's warnings as private `danger` items. Leaving ends that exposure. Even if
one wait crosses every threshold, zero health only allows the player to ask for the fatal step.
The request repeats the warnings and explains losses, belongings and save consequences.
Until another event, the player's `look.condition.fatalQuestion` repeats the question,
the `yes` action for `play_act` and how to decline by withholding confirmation.
With a setback the same body wakes in the declared space and still counts for group waits.
In games with danger or setbacks, those who see the fall learn who fell, without the wake
location or cost. Undo restores the body and possessions together unless
`playerNeeds.finalDeath` ends all saves and undo history at confirmation.

A body whose player [stepped out](mcp/play/play_leave.md#stepping-out-while-play-moves-time) follows the world's `steppedOutBody` rule.

## Leaving

A joined visitor sends `visitor.leave` with `{schemaVersion: 1}` to leave the world from any place.
[Leaving a private world for good](private-worlds.md), or a removal, adds `forGood {by?, things?, spaces?, plots?}`
to the event: who removed them, and what became nobody's. For someone already away, and in each other place of
the world, `visitor.ended` records the same without witnesses. A later stay has another membership id.
Without a place it is refused as `not-joined`. Nothing the visitor holds can make it refused, and it
needs no `expected.partitionRevision`.

Everything the visitor holds is first put down where they stand, whatever the pack's mobility
bindings say about dropping: one ordinary `drop` in a `visitor.mobility` event for each thing held,
with no policy versions. Those near [see each](../../packages/kernel/docs/visitor-acts.md). What a
thing contains stays in it. Then one `VisitorTransition` records
`{kind: "left", spaceId, arrivals: [], departures}`, where `spaceId` is the place they left. The
receipt has no `visitorSpaceId`.

After it the visitor is nowhere: no look, roster, whisper or hearing reaches them, and a shared
guest perceives nothing. Those in the place perceive the leaving as they do a move away. A later
`visitor.join` starts at the entry again. Their row stays in the world's state
with a null `spaceId`, so what they discovered and which doors they used stay known to them.

## A full world

When the visitor policy sets [`maximumPlayers`](../../packages/world-pack-sdk/docs/visitor-policy/guests.md), a
`visitor.join` that would place one more visitor is refused with code `world-full` while that many
other personas have a place. The decision records `policy-denied`. The count is taken under the
partition lock, of visitors who may still visit. Resuming is never refused for it.

## Room speech

After joining, send `visitor.say` or `visitor.emote` with `{schemaVersion: 1, text: string}`.
`visitor.say` may add `actorId`, the character it is said to; if that character hears it, it
[stays to talk](../../packages/kernel/docs/characters.md#exchanges).
For `visitor.whisper`, add `recipient: {kind: "persona", personaId: string}` or
`recipient: {kind: "character", characterId: string}`.
Text must be well-formed Unicode, nonblank, free of NUL and at most 512 UTF-16 code units.
Under the gift lock, the journal checks each visitor row of the recipient persona. Exactly one authorized match must be in the
speaker's room. A character recipient must be an active conversation character in the
speaker's room. Missing, ambiguous or self-addressed targets return `absent` without an event.

Each accepted command records one `VisitorSpeech` at the locked anchor without changing
the physical revision. Event attribution supplies the authenticated speaker. The payload
contains `kind` (`say`, `emote` or `whisper`), `spaceId`, `text` and the sorted object IDs
of active local conversation characters in `witnesses`. With a perception policy, only
declared actors who perceive the sound of a say or the sight of an emote at full detail
qualify. Without one, all active local conversation characters qualify.

With a perception policy, each declared witness of a say or emote gets a
`PerceptionRecorded` citing the event: a say by sound, an emote by sight, reason
`space-contents`, at full detail of the room with no actor or target. Each also gets an
`EpisodeRecorded` under `clockgrove-visitor-speech-salience@1`. The drafts are computed
live with the command and rebuilt from the journal identically, with no model call, each
perceived at the event's recorded simulation time.

A whisper to a persona records no resident witnesses. The journal binds `recipientPrincipalId`,
`recipientWorldMembershipId` and `recipientPersonaId` to the authorized transition.
The feed checks all three on live delivery and replay. A whisper to a character records
`recipientActorId` instead, and its `witnesses` are the onlookers an emote there would
have, without the recipient. With a perception policy, the recipient perceives the words
by sound with reason `direct-target`, and each onlooker sees the whisper happen by sight
without its words; both get episodes as above. A recipient the installed policy keeps
from hearing the whisper in full (sound occluded, access denied or reduced) hears no words:
the journal records `recipientUnheard: true`, and the recipient among the `witnesses` when it
can see the whisper, so live and on replay it only sees it, as an onlooker would, or perceives
nothing. Visitors who see either kind of whisper see the participants in their
[feed](perception-feed.md), never the words unless addressed.
The command response and causal inspector expose only `kind` in the event payload. Public replay bundle v1 requires
contiguous history, so export refuses any range containing a whisper.

An addressed say records whom it was put to. Each answer is a separate line remembered
by its speaker and those who heard it. The journal keeps the public appearances and
who saw each person at the time. Recall gives a listener without sight the words alone.
A resident who sees a request for silence remembers the gesture on the committed
`visitor.quiet` agreement. A refusal leaves no event.

## Sounds

After joining, send `visitor.sound` with `{schemaVersion: 1, action: {kind, at?}}` to make a sound
that is not words. The optional `at` is where it is meant: `{kind: "persona", personaId}`,
`{kind: "character", characterId}`, `{kind: "thing", objectId}` or `{kind: "exit", exit}`. It must be
in the room, or the act is refused as `absent`. A sound changes nothing it is aimed at, but a
character who hears one made at it [stays to talk](../../packages/kernel/docs/characters.md#exchanges).

| `kind` | Carries | Length |
| --- | --- | --- |
| `hum` | the room | 20 s |
| `sing` | one way out | 30 s |
| `clap` | one way out | 5 s |
| `noise` | one way out | 3 s |
| `knock` | one way out | 2 s |
| `whistle` | two ways out | 3 s |
| `call` | two ways out | 2 s |

Each accepted command records one public `visitor.sound` at the locked anchor without changing the
physical revision, unless a character it is made at stays to talk. It holds the kind, the aim, `spaceId`, `carries`, `lengthMs` in world time and who
heard: `witnesses` in full in the room, `saw`, those of them who also saw who made it, and `faint`,
each `{actorId, spaceId}` who heard it less clearly. The length is declared: no clock waits for it.
The receipt and causal inspection expose only `kind` and `lengthMs`.

The [audience resolver](../../packages/kernel/docs/perception.md#anchored-observers-and-sound-through-exits)
decides who hears. In the room the world's hearing range decides, and rain shortens it. Beyond the
room each way out costs one unit of that range. A place whose pack entry is closed stops the sound. A
room visitors built does not, whoever it admits. In the dark nobody sees who made it.

Declared characters who hear it get a `PerceptionRecorded` by sound and an `EpisodeRecorded` under
`clockgrove-visitor-sound-salience@1`, live and on recovery alike. Their memory names the maker only
when they saw them. A guest in the room reads who made it and at what, or only the sound when they
cannot see. A guest beyond reads the sound and the way it came by.

When a player's [own words](#referee-settlement) become a sound aimed at a resident who can talk, the
resident answers as in [guest talk](guest-talk.md), told the kind of sound and never the player's
words. When the resident cannot take a turn, the sound is still made.

## Looking closely

After joining, send `visitor.examine` with `{schemaVersion: 1, target: string, sense?: "look" | "listen" | "touch" | "smell" | "taste"}` to look
closely at a thing in the room or in hand, the current place (`here` or its id), a visible way (local exit name or `way:<name>`), or another visible
player here (persona id). Omit `sense` for the combined reading. The receipt's `examined` holds `targetId`, `name`, `text`
and `facts`, each `{fact, senses, value, words}`: what this visitor's senses and know-how
[tell them](../../packages/kernel/docs/examining.md). The answer never says that anything was left
out. A target they can't name there is refused as `unknown-target`, with no event.

An accepted command records one public `visitor.examined` at the locked anchor, without changing the
physical revision or the time. It holds `objectId`, `spaceId` and `witnesses`, the characters who saw
it, and never what was learned. For place and player targets `objectId` holds the space or persona id. For a way it holds `way:<name>` within that space. The receipt's event payload and causal inspection are empty.

Each witness gets a `PerceptionRecorded` by sight and an `EpisodeRecorded` under
`clockgrove-visitor-examined-salience@1`, live and on recovery alike. A guest in the room who can see
reads who looks closely at what, a divided amount or a brought thing by its public name.

A pickup can return private `examined` facts by touch. For an anchored or too heavy thing the
refusal reason includes what the attempt revealed. Witnesses learn no such facts.

## Found media

After joining, send `visitor.play` with exactly `{schemaVersion: 1, target: string}` to
play a recording, view a photograph or watch a film the pack declares
([`media`](../../packages/world-pack-sdk/docs/visitor-policy/found-media.md)). The target
follows the speech text rules and names an object within reach, like `light`.
Each refusal is a visitor denial with no event and no state change: `not-joined`,
`unknown-target` (out of reach or unknown), `not-media`, `unplayable` (broken or
consumed), `no-player` (no working declared player within reach) and `too-dark`
(the medium needs light and the room is dark for this visitor).

An accepted command records one public `visitor.media` event at the locked anchor
without changing the physical revision. Its payload holds `objectId`, `spaceId`,
`kind` (`recording`, `photograph` or `film`), `text` (the transcript or description,
nonblank and at most 4000 UTF-16 code units) and, when declared, `assetId`. For a
[brought thing](player-media.md#its-words) it holds exactly `objectId`, `spaceId`, `kind` and
`mediaId`, never the words. The engine
never reads an asset file: the asset ID is carried exactly as the pack gives it, so a
missing or unplayable asset changes nothing in the world. The event never holds the
pack's `file`. The command receipt and causal inspection
expose only `kind`. The text reaches visitors through the
[perception feed](perception-feed.md#found-media).

Declared characters perceive the event like a visitor object use: a recording by
sound, a photograph or film by sight, from the object's position. Each perceiving
actor gets a `PerceptionRecorded` citing the event, and at full detail an
`EpisodeRecorded` under `clockgrove-visitor-media-salience@1`. The drafts are
computed live with the command and rebuilt from the journal identically, with no
model call, each perceived at the event's recorded simulation time; what a character
knows of the medium follows only from that perception. A full-detail episode's memory
embedding text holds the medium's words (a brought thing's never), and its recalled memory
text in Talk quotes them, marked as words with no authority.

## Shared visitor moderation

Speech screening starts off. [Player reports](mcp/player-reports.md) always enter this queue. A human world owner can call
`PostgreSqlVisitorModeration.configure(authorization, worldId, [])` to let
speech through and send every accepted say, emote and whisper for manual review.
Supply up to 32 literal phrases instead to also flag case-insensitive substring
matches. No model or external call is needed. Pass `null` to stop collecting
new entries. Flagging itself never sanctions a visitor.

Human reviewers poll `queue(authorization, worldId, afterId)` with the world's
owner role or `runtime:moderation-review` grant. The reviewing membership and
transaction must both allow `public_scene`, `conversation` and `operator_evidence`.
Each entry includes the text, flag status, speaker and target principal IDs and
up to three preceding public lines in the room. Branch context includes parent
speech through the partition's fork cut.

A whisper targets its bound recipient. For public speech, a whole principal or
persona ID in the text names a target, ignoring case. Only other visitors
anchored in the room with current command or observation access qualify.
If no such ID matches, the line addresses all those visitors. This affects
notices only, leaving public delivery unchanged. Current world members poll
`notices(authorization, worldId, afterId)` for their own flags and actions.
Start each feed at `"0"` and advance its own cursor to the last returned
`id` after handling each page of at most 50 entries.

An issuer-authenticated human owner or reviewer can call `act(authorization, worldId, id, action, reason)` on a flag or report. The journal records that person’s principal and one action per entry. Only the owner can call `undo(authorization, worldId, id)`, which reopens it under a fresh id.
A `warn` sends a notice, a `mute` refuses further speech and a `remove`
revokes world membership. Read the queue again to see the action and moderator.

## Character witnesses

At the locked state of a transition, active characters who recognise the visitor by
sight are recorded in sorted `arrivals` and `departures` lists. Each room has its own
light. `heardArrivals` and `heardDepartures` record anonymous footsteps when sight
fails. For a laden crossing they include everyone who hears the heavy footsteps.
Visitors one passage from the arrival hear anonymous footsteps in either direction of travel through that passage.
These lists stay private. The latest placement of the authenticated speaker supplies
the transition for [talk](conversations.md#talk-and-say).

For a pickup, drop or gift, identifying the visitor requires full sight both of
the visitor and of the handling. A recipient with touch can feel a gift without
identifying its giver. These acts are otherwise quiet. A break has its own sound.
The conversation recalls the last perceived handling at the observed cut, without
object, recipient or witness names. Separately, a resident with full sight remembers
each pickup, drop, stowing, removal, offer, accepted gift, call back and newly brought
photo or recording in order. A hidden show or pass can be heard anonymously.
The resident recalls the visible names at the time, including the recipient, and
only the public appearance of a thing. Another visitor's discovery stays private.
Body senses and the installed audience policy
apply when the act happens, including when its consequences are later recalled.

## Native requests

Use [world commands](runtime-world-commands.md) for join and move. Keep the live partition's
space and epochs in the envelope even after moving. The owner attributes the command to
the authenticated membership's persona. Successful receipts include `value.visitorSpaceId`.
A denied receipt includes `value.reason`. A refused exit includes `value.refusal.reason`.

Send `POST /v1/runtime/visitors/state` with the same bearer credential and the observation
request `{version: 1, tenantId, worldId, timelineId, spaceId}`. Like movement this requires
an active person with `runtime:world-command` and `public_scene`. The response is JSON.
On success (200) it contains `ok: true`, `spaceId`, `name`, `description`, `exits` with
`name`, and local `entities` with `id`, `name` and `description`.
The local `name` identifies the way for movement even when its destination is unknown.
Use the direction or words on the way itself, never an ID derived from the destination.
An exit includes `to`, `destination` and any article or proper-name metadata only for a
place the visitor has entered, an exit marked `showsDestination: true`, or a visitor who
knows the exit's `destinationLesson` (a declared know-how ID). A built room is shown
to its owners. A lit way in darkness need not reveal where it goes.
The anchor is read through the sequence covered by the loaded partition state.
A missing or inaccessible location (409) returns `ok: false`, `code` and `reason`.
An authorization refusal (403) returns `error` and `reason`.
In `@clockgrove/client`, `WorldClient.readVisitorState(credential, scope, signal, { consume: true })`
returns `look` and unread `items` together and advances the cursor. Omit the option to leave items unread.

Before submitting a visitor command, send `POST /v1/runtime/visitors/state` with `remember: false` and
the same credential, grants and observation request as look. The response’s `command` object
echoes `version: 1` and the four scope IDs and returns the caller's
`worldMembershipId` and `personaId`, plus `routingEpoch`, `authorityEpoch` and
`partitionRevision` as decimal strings. Both epochs follow the partition's
routing epoch. Use the revision for `expected.partitionRevision` when moving.
With `revision: false` in the request, the answer leaves the revision out and never waits for a world that is
catching up: enough for an act that needs no revision, or to ask again about one already sent.
The read reserves nothing. The owner checks the command against current authority
and partition state when it arrives.

In `@clockgrove/client`, call `WorldClient.joinVisitor(access)` and keep the same
scope for `moveVisitor(access, exit)`, `sayVisitor(access, text)`,
`emoteVisitor(access, text)` and `whisperVisitor(access, personaId, text)`.
Each call reads the context before submitting a fresh command. The SDK sets
`requireVisitorIdentity: true` on the outer command request. The worker compares
the command attribution's membership and persona with the submitting caller's
authorized IDs. A mismatch returns 403 `authorization_refused` before execution.
Requests without this flag retain server-supplied attribution.

Check `VisitorCommandResult.status`. A `"committed"` result is a `VisitorReceipt`
with `visitorSpaceId`. A `"refused"` result carries `refusal.code` and
`refusal.reason`. A `world_mode_refused` reason can be `null`. A `"waiting"` one is a `VisitorWaiting`: the act
[waits for an earlier one](runtime-world-commands.md#a-players-time-in-a-running-town), and `acts` in the scene look says how it turned out. For `"failed"`, inspect `refused` because the client could
not decode a decision. `decodeVisitorCommandResult` and `decodeVisitorReceipt`
accept canonical response bodies. `decodeVisitorRefusal` accepts a
`{ code, reason }` object.

## Visitor map

Send `POST /v1/runtime/visitors/map` with the same credential, grants and observation
request as look. In `@clockgrove/client`, call `WorldClient.readVisitorMap(credential, scope, signal)`
to receive a `VisitorMapView`. A successful response echoes `version: 1`, `tenantId`,
`worldId`, `timelineId` and the partition's `spaceId` alongside `places`.

Living looks use `ambient` for ordinary sight, `illuminated` when a source enables sight and `dark` for no sight. Optional `lightWords` gives the pack's phrase. The place's own light, sky and standing water are separate `visibleFacts` with subject `here`. Other subjects are public handles. Each row has a `fact`, a categorical string `value`, `words` and `senses` containing only `sight`. A look omits the list when empty. The picture compares these same readings between looks. Use `clockgrove pack visible --pack DIR` to inspect possible values by pack id and visitor role.

Each place has its own `spaceId`, last observed `name`, `light` (ambient, illuminated or dark)
and `exits` in observation order. Entry and departure record the local view. Reading
the map refreshes only the room where the visitor stands. Darkness reveals no new
room name and preserves known exits. A first visit in darkness shows `Darkness`.
Each exit carries its `name` and a boolean `taken` that becomes true after a
successful crossing from here. Its `to` appears only once both places are known.

The map starts empty and lists places once in first-entry order.
After a private undo or restart, rooms seen only in earlier play follow the
current rooms with `fromBefore: true`. Visiting one again replaces it with the
current observation. Earlier rooms confer no movement knowledge or access.
The authenticated principal, membership and persona determine whose visits count.
A confirmed restart carries each player's map to their replacement membership
in the same space under the same principal and persona.
An authorization refusal returns 403 as for look.

## Live object mobility

Over HTTP a member presents the trusted bearer to `/v1/runtime/guests/join` with the scope to check their existing membership. Submit `visitor.join` through the command route. The first successful `/v1/runtime/visitors/state` gives the authored `opening` first. The player’s recap keeps it. The play tools defer this step until they can deliver the combined look and perceptions.
Trusted composition supplies the matching installed space definitions alongside
the visitor policy for `visitor.mobility`. Its payload has `schemaVersion: 1` and
an `action` with `kind` and `objectId`. Use `pickup` or `drop`, add `containerId`
for `placeInContainer` or `removeFromContainer`, or add a `recipient` for `give`
(`kind: persona` with `personaId` or `kind: character` with `objectId`).
A gift to a visitor opens an offer. The giver keeps the thing. The two visitors'
looks list `gifts` with an opaque `id`, `incoming`, the other person's `personId` and
`personName`, and the thing's `name` when known. Send `visitor.mobility` with action
`{kind, giftId}` using that id. The recipient can `accept-gift` or `decline-gift`
and the giver can `withdraw-gift`. Replacement, departure or loss of the thing
ends the offer. Acceptance rechecks the giver's permissions and the recipient's
load. A character still answers immediately.

Only `visitor.move` can initiate a crossing. It checks all carried objects
before appending the anchor change and physical effects together.
Supply `expected.partitionRevision` for every `visitor.mobility` and for
`visitor.move` when carrying anything. Anchor-only moves may omit it.
Ordinary containment and retirement commands cannot alter held objects
or their contents. Gift recipients must pass the same privacy ceiling
validation as the sender under the membership lock.

The journal checks membership roles under lock. A mobility decision records
the affected objects, action and ordered policy bindings in its inputs, including
policy refusals. A committed `visitor.mobility` event advances the physical
revision once. Replay applies the recorded parent change or destination frame
without consulting new policy. The same event says who holds the
object from then on, which the object's own row keeps.

## Visitor inventory

With mobility enabled, a successful look includes `inventory`, the sorted IDs
held directly by the authenticated persona on this timeline. Room listings omit
held objects and container contents. Successful transfers return `value.inventory`
and a mobility event whose public payload contains only `kind`. Witnesses and
mobility policy versions remain in the journal. A policy refusal returns 409
with `value.refusal.reason` naming the restricting policy and version.

## Preview partitions

After physical branch materialization, the journal uses the fork's captured visitor membership
and the current live membership. Both must allow public scene access and world commands.
Revocation, a different persona or mismatched command roles refuse the action. Gifts check
the recipient's membership and latest presence on the same history.

Read the parent partition only through the manifest's head sequence, then the preview suffix.
Use this sequence for anchor replay, inventory and possession checks on ordinary containment
edits. Physical containment starts from the fork snapshot. Preview commands append only to
the branch. A later live pickup, drop or move cannot change this history.

## Visitor use and physical condition

For a [pack use](../../packages/world-pack-sdk/docs/visitor-policy/uses.md), send `visitor.use`
with the offered `use` name, `targetId` (the current space for a place) and `toolId` only
when the offer includes one. Supply `schemaVersion: 1` and `expected.partitionRevision`.
The receipt carries `after`. The act can require confirmation. Public Why omits the named use details.

For a built-in physical use, send `visitor.use` with `expected.partitionRevision` and a payload containing
`schemaVersion: 1`, `toolId`, `targetId` and `use`. The authenticated visitor must
have joined. The tool must be carried directly or loose in the same space as the
visitor. The distinct target must be loose there. The tool's `toolUses`, the
target's `targetUses` and its independent `visitorUses` must all include the verb.
Mobility permissions grant no right to use an object. A refused action returns
409 with a plain-language `value.refusal.reason`.

When a use would break or consume a target, tool or material, the target is marked `irreversible`,
or its `irreversibleUses` includes the verb,
a valid action first returns 409 with `value.refusal.code` set to
`confirmation-required`. Display the loss named in `value.refusal.reason`.
The rejected receipt records a binding digest but emits no event. To accept,
send a new command ID with the same visitor, action, target, tool and partition
revision, adding `payload.confirmCommandId` equal to the warning command ID.
A different act cannot use the warning. The confirmed event payload and Why’s
`visitorUse` carry `confirmed: true`. An exact retry reads its receipt.

The same receipt is required before holding a flame to a thing sets it
burning or a hand drop breaks the dropped item. Warming or drying a thing
without igniting it needs no fire warning.

A visitor who can see a support and what will fall gets the same confirmation
before bringing it down, including by pickup, a joint lift or asking a character.
One warning names the foreseeable falls in settling order. Repeat the command
with `confirmCommandId` only after agreement. A changed scene or different act
requires a fresh warning if the fall is still foreseeable. Unseen falls proceed
without warning. Their sights and sounds follow ordinary perception rules.
The journal keeps the physical damage for replay. Mobility and use receipts omit
that delta, including on an exact retry.

A successful action advances the partition revision and emits one public
`visitor.use` event. Its payload records the two object IDs, use, space, resulting
condition, revision and simulation time. The envelope identifies the persona.
A use on a [group](../../packages/domain/docs/amounts.md#visitors) records `lost` instead of a condition.
Why for that event or command includes `visitorUse` with `eventId`, `use`,
`toolId` and `targetId`. The transient sound cue originates at the target.
Declared listeners hear according to the world's sound range and acoustics.
Like a resolved confrontation, a full-detail use meets the episode threshold
under `clockgrove-visitor-use-salience@1`.

`visitor.use` also shows, feeds, leads and binds a character, and `visitor.ask` asks one to act
([characters](../../packages/kernel/docs/characters.md)). `visitor.ask` needs
`expected.partitionRevision` too. What the character does is recorded as the act itself, with
`asked` naming it; public responses omit `asked` and `deed`.

`visitor.order`, `visitor.question`, `visitor.detain` and `visitor.hear` send a character elsewhere with
an [order](../../packages/kernel/docs/orders.md), and deal with whoever carries it.

An entity's optional `useCondition` records its strongest mark (1 light, 2 moderate,
3 deep) and any `opened`, `broken` or `consumed` flags set to true. It survives
retyping independently of authored physics. Opening and consuming record outcomes
without granting mobility rights. Broken or consumed objects cannot participate
in further uses.

When a use, a tear included, leaves a new or stronger mark or breaks the object, the condition
records the public journal event as `damageEventId`. A weaker or equal mark,
opening or consuming keeps the existing cause. Visitor look returns this ID
beside the visible target's description. Guests and players in a private world pass it in
`eventIds` to [`POST /v1/runtime/visitors/state`](mcp/http.md#perceptions),
which explains only what they perceived. `POST /v1/runtime/why` refuses them. A town's members
pass it there as `eventId` under the existing observation grant.

Strike and pry use gameplay grades. Light implements below 250 g score 1,
ordinary tools below 750 g score 2 and heavier tools score 3. Add tool hardness
and subtract target hardness from the material table. Built-in strike grades
use glass 0, steel 2 and other materials 1. Pack hardness overrides these values.
Subtract one for the slower force of prying. Clamp the result to 1–3. A grade
of 3 breaks a breakable target. Replay applies the recorded condition directly.

## Referee settlement

The application prepares an unmodelled action after the caller has authenticated
the visitor and resolved the public tool and target handles. It applies the same
text rules as visitor speech (1–512 UTF-16 code units, nonblank, well-formed,
without NUL). Only a pair eligible for a local strike produces a gateway request.
The caller assigns a unique call ID and supplies the alias. The prompt includes the action and
the two pack descriptions. When local conditions apply, it also lists the
conditions and the exact effects available now. Hidden things use request-local
references. Only an explicit referee permission can offer discovery.

Keep the prepared context private. Reject receipts for another call, world or
visitor. A changed anchor, failed call or disallowed proposal leaves state unchanged.
Others can act in the place during the call, except where time moves with play. A ruling of any kind counts
if the acts and effects open to the player are the same at settlement as when it was asked. Otherwise
the attempt is refused with `scene-changed` and the worker asks again on the new options, at most three
times. Each ask is its own command (`<attempt>:again`), with its own reservation and receipt, so a
repeated command asks nobody. A chosen act refused in its turn is asked again the same way if the
options changed. Recheck both the original offers and the current conditions,
since lighting can change without advancing the revision. Record the refusal
cause in the outcome. A successful discovery records a private `visitor.sense`
fact for the acting persona without a strike or revision change. A stronger non-breaking mark within the strike limit, permitted
destruction or lethal blow advances the revision. The decision event ID identifies
the damage cause. Pack strike warnings apply. Destruction and death always require
confirmation. It holds for the same words while the effect, the target and what falls with it are unchanged,
whatever others did. Recheck the saved ruling under lock without another inference.
The confirmed outcome and Why’s `visitorReferee` carry `confirmed: true`.

A lethal blow requires a living target with an installed lifecycle kind. The pack
must mark the target irreversible for strikes. The new strike must reach grade 3. At the
recorded simulation time the confirmed strike reduces health to zero, then
`lifecycle.died` records death. Cancel the actor’s decision and record
`lifecycle.successor-intended` when configured. Replay applies the recorded
strike and subsequent events in order without inference or force calculation.

Keep the action, canonical pair and gateway receipt private, with unknown costs
as null. Show the interpreted AI disclosure, explanation and any new mark grade.
The mark answer and perceived damage history identify the target and tool by public handle.
The first page of `play_recap` includes recent `attempts` with the player's own recorded
`words` and `interpretation`, oldest first, up to the scene page size. A choice can
have no scene event. Include earlier places the author can still observe. A failed
call or invalid proposal is `undecided`, a ruling of no effect is `none`, and a refused
discovery names no hidden thing. Taken-back acts and decisions are omitted before paging.
If no act was selected because the call failed or was refused and writing was on
the menu, the sentence is withheld and `undecided` has null words.
For a writing, `words` quotes only the screened writing on the thing (`writing: "written"`).
After erasure it is null with `writing: "gone"`. A refused writing has null words,
`writing: "refused"` and a reason. Only the author gets these attempts.

A player's own words reach any act through `visitor.referee` over the authenticated
world command route. Include `expected.partitionRevision` and a payload such as
`{"schemaVersion":1,"action":"I'll take the lantern."}`. The client accepts
`{ kind: "referee", action }`.

For [several acts in play_act](mcp/play/play_act.md#several-acts-in-words), the same
call picks the first act and identifies the first word of the next one, if any.
The referee records only the continuation offset alongside its answer. The play
tool takes the untouched suffix to a fresh menu after a commitment or wait, up to
eight acts. It reports the first stop and remaining words. Only the model identifies
intent. Speech, questions and instructions to someone stay whole.

Under lock, each [family of act](../../packages/kernel/docs/visitor-families.md) lists the
acts open to the player where they stand. For a reversible act the words menu also
lets the reader choose the direction that is already true. This choice explains the
state with a `no-effect` refusal, spends no time and dispatches no command. It uses
the same visible names as the act. Blind attempts disclose no hidden state.
To resolve references, the model also sees the
player's last act and available words from their own journal in this visit, excluding
taken-back events and resident replies. Speech includes the addressee when known. If any match will do, the model picks one. If the player means a
particular act but leaves the choice unclear, the model asks which and nominates
matching acts by closed choices. The `no-effect` refusal quotes up to four distinct
visible menu names, including strikes. Each speech act and recipient can be
nominated only once, in the selected wording. A single distinct name can be confirmed.
With no safe name, the ordinary no-match refusal applies. The question takes no time
and changes no scene. The model picks from the current menu as usual. When its pick
matches an exact label from the last question, speech and operands use the original
sentence. A possible writing stays out of history. The worker holds it only for the
next attempt in this visit. All asks for that attempt share the same held words,
and a question from a later ask counts as the question for the next attempt. If that copy is lost the player must repeat the words. The pick becomes
the player's own named command, with the ID `<attempt>:act`, authorized, screened and
refused as if they had named it. The answer is that command's, with the act in
`value.ruling`. Words said to a resident take their Talk turn. The attempt records the
choice in its authority decision and receipt, with no event and no time spent, so replay
sees only the named act and asks no model. An act the world asks to confirm answers
with its warning, to be confirmed by naming it.

For speech the referee can choose a direct line unchanged, a passage by first and last
segment (including punctuation and symbols), or an indirect report. A public Say
can name another visitor in the ruling. Everyone in earshot hears the usual Say
and no resident takes a Talk turn. A passage can omit an introduction like “shout”.
English reports to visitors can read as a first-person account. Only the addressed
resident's conversation gets the `[Reported speech] ` prefix, within the speech limit.
Named Say, Talk and Whisper always use the supplied text.

An act that needs a name, a description, an amount or a set, such as building or a trade, asks a
second closed question about the same words. A text is a run of the player's own words, picked by
its first and last word. An amount is picked digit by digit, each member of a set by yes or
no, and one thing out of several, such as what a sound is aimed at, by its place in a list that ends in
none. For an unnamed amount the answer is none at every digit. If mixed with digits, none fills a zero place in a positive number.
Only zeros alongside none still mean omission. Watering uses as much as the
vessel holds. Giving, pricing and either side of a trade ask how many. Other amounts default to
one. An explicit number or all of a known supply takes precedence. The act's ordinary rules then
judge the result, and the answer names the quantities used. Words that leave a required part out are refused with
`no-effect` and a reason asking for it, as is an amount with more digits than the act could take.

An attempt in words alone is kept as an id: its sentence goes to the place's owner beside the
command, and the authority decision then records it. A sentence that becomes
[writing on a brought thing](player-media.md#writing-on-it-tearing-it-up-and-answering-it) is never
recorded: the choice says only where in it the writing stands, and `<attempt>:act` is a
`visitor.write` whose words are screened, kept and erased as a named one's. The id is made
from the command ID and the words, so the same ID with other words is `command_id_reused`. The words'
answers are recorded as word numbers alone.

Standalone questions in any language about what the player carries or the time or day
use the first act-boundary choice. The `no-effect` reason answers with carried names
(or an empty inventory) or the local light reading from the player's look. Without a
reading the player cannot tell the time. These questions take no world time. A question
addressed to someone stays speech.

Words that fit nothing are refused with `no-effect` and up to four acts open now.
Joining and withdrawing media are not on the list; [leaving](#leaving) is. A long list is asked in order, one closed choice per page including none.
If several pages nominate an act, the referee chooses again among just those nominees
in the same order. No nominees means no effect. An unaskable page or a comparison
that cannot reduce the list makes the referee unavailable. Follow-up questions about
the chosen act share one call when they fit. A long list of targets or words uses
the same page and comparison rule, keeping the original labels. An act picked in one room is refused with `scene-changed`
if the player has moved to another before it runs, as is a new invitation list once the room's
invitations have changed.

Vercel AI Gateway answers these questions as decisions. A direct Anthropic key or OpenRouter
answers them on the referee's own route. Each call first reserves the most it can cost, from an
input and output limit it enforces.

Strikes and discoveries are on the same list and are settled by the attempt itself. Either
`toolId` or `targetId` narrows an attempt to those alone, by public name or handle.
Supplying both fixes the pair. The owner checks the exact
effect and IDs against the original menu and current world before applying it.
The selected canonical pair stays in private evidence. Irreversible effects
still require confirmation of the same action and hints.

For local play, `world dev --referee-script <file>`
or `runLocalWorld({ refereeScript })` can supply a JSON object keyed by the exact
action text. To record a sequence, add a one-based word label such as `"next":"4"`
to the first pick and supply the next pick under the exact suffix beginning there.
A recorded mark includes `kind`, `grade` and, for an unfixed pair,
the selected public `toolId` and `targetId`. A recorded act is
`{"kind":"act","act":{"kind":"move","exit":"north"}}`, where the operand `"*"` is the first one
listed. An optional `answers` object holds the answers to the second question by name, the first
of them under `first`. Missing entries refuse with
`referee-unavailable`. No model key is needed.

The shared world owner resolves hints under lock and commits the prepared
command before reserving spend and calling the model.
Each model reply settles its reserve, records operator evidence and saves the answer
in one statement. If a visitor loses access during hint screening, the call still
counts toward usage and costs, but the hint is neither saved nor shown.
A choice awaiting further pages, comparison or operands stays on the pending receipt until
the complete ruling is ready. A keyed retry restores the command envelope from
the matching request without keeping the player’s words in the key store.
Settlement takes the locks again and writes the decision with private evidence
in the authority decision's inputs. The author's own attempt text lives separately in
`player_attempt_words`. Deleting the matching player history receipt removes the text.
A disabled, unavailable or exhausted route
refuses the action without a model decision. An exact retry resumes a saved answer
or reads the terminal receipt. The private referee evidence names the model outcome
(`picked`, `off`, `budget`, `unavailable`, `invalid` or `not-asked`) and the exact refusal.
A guest without a words model can still use listed acts. A spent allowance is
distinct from a temporary failure to reserve it. A dispatch without a saved answer stays pending
and cannot spend again.

## Referee budget

An authenticated person who owns the live world can send `POST /v1/runtime/usage/referee`
with a Bearer issuer token and JSON fields `version: 1`, `tenantId`, `worldId`, `timelineId`,
`spaceId`, `enabled` (boolean) and `limitMicrousd` (nonnegative safe integer).
The scoped membership needs `runtime:world-inspect`, `runtime:world-operate` and
the `operator_evidence` ceiling. Success returns `enabled` and `limitMicrousd`.
The visitor referee defaults to off. A hosted world whose owner has no sign-in can have its
[environment](../runbooks/infrastructure.md#players-own-words) switch it on at each deploy. Its allowance applies across
the world. Each call reserves its maximum cost in micro-USD before dispatch, counting
at least one unit even for free routes. Changing settings preserves accumulated spend.

## Qualifying the visitor referee

With the [PostgreSQL toolchain](../runbooks/development.md#tools) installed, run
`pnpm run qualify:referee`. It submits ten actions through the native Worker in a disposable
fixture world. Each output row gives the action, AI decision and journaled cost in micro-USD.
With `VERCEL_AI_GATEWAY_API_KEY` unset it uses recorded gateway replies and checks exact outcomes
and costs. The ordinary runtime test always uses those recordings.

For the post-merge live run, supply `VERCEL_AI_GATEWAY_API_KEY` through the operator environment
and run the same command. This sends the fixture prompts to Vercel AI Gateway and incurs charges
against the fixture's one-dollar model allowance. Live decisions may vary. The journey checks
that every call completes with a cost and that only the local desk can gain a mark.

## Private visitor senses and hearing

The application contract in `settleVisitorSenses` takes the authenticated principal,
membership and persona, installed map, locked world, possessions, that visitor’s
senses and one authorized post-act anchor per distinct visitor identity. For a physical act the owner supplies the accepted final world and, on
movement, the named crossing. A refusal produces no drafts. A successful listen
or touch returns the visitor's new names and public handles. The command answer
includes only the acting visitor's sound changes.

The owner appends the returned version 2 drafts after the other events of the same
command in the same transaction. Each uses the next command event index, the
command's attribution, causal root action and authority decision. A retry reads
the existing receipt. Each discovery or flame change produces one `visitor.sense`.
The existing `VisitorTransition` records passage memory. Comparing exposed flames
across the complete act produces one `visitor.hearing` per changed sound and
in-range listener, in policy order and then by the serialized tuple of persona,
principal and membership. Its payload identifies the hearing principal, membership,
persona and room and, for a sound from another room, the `exit` it was heard through then,
while envelope attribution stays with the actor. The hearing's
event ID can be cited by later rules.

After the visitor hearings, each changed sound leaves a private `visitor.hearing`
in each reached room with active declared listeners. Sound occlusion, inattention
to sound and denied access exclude a listener before recording. The standing
sound supplies the reach. The record holds the listeners’ ids, their room,
whether the sound was distant and the words they heard, including the direction
when known. It has no visitor identity or act. Only the visitor variant goes to
the player feed. Replay uses the recorded audience and words.

Both private types are `operator_evidence` and unavailable to actor subscriptions.
The world's state holds what each says was found, lit or put out, and `sensesOf` gives
one visitor their own crossings and discoveries with the flames everyone shares. A server
that folds a public record reads the finds beside it and never sends them on. Hearings
stay journal evidence. `decodeVisitorHearing` verifies the visitor variant by payload hash.
Use `visitorSoundChanges` for the authorized visitor’s feed and Why. It returns
the recorded text, kind, event ID, causing command ID and act, omitting the
sound's internal ID, room and identities. The application journey in
`packages/application/test/visitor-senses.journey.test.ts` proves reconstruction.

### Runtime commands and storage

The `visitor.sense` command takes `{ schemaVersion: 1, action }`. The action is
`{ kind: "listen" }`, `{ kind: "touch" }`, `{ kind: "light", target }` or
`{ kind: "extinguish", target }`, where `target` is a public name or handle.
Listening and touching also record a `VisitorSpeech` of kind `emote` in the engine's
own words, so whoever is there sees the visitor do it. It never says what they found.
The optional `found` list pairs each new handle with its name. Optional
`soundChanges` lists only changes heard by the acting visitor.

In worlds with sensory rules, a successful runtime look lists the standing sounds
currently audible in the room as `sounds` in policy order. Where standing sounds
are declared, a successful listen also returns this list at the act’s journal cut.
An empty list means none are audible. Beside it `heard` gives each one's description
(`sound`, never its ID), its `text` and, from another room, the `exit` it comes through.
The runtime's sensory look includes `soundChanges`
in journal order through the same sequence as the room and inventory. Each
`{ kind, text, cause?, act?, eventId, sound, exit? }` explains the change inline, `sound`
and `exit` being as `heard` gave them where and when it was heard: a source carried elsewhere
since changes neither. A hearing journaled before exits were recorded gives one only for a
sound of a place. Only for the listener's own act does `cause` identify the command,
`act` name the action and `eventId` cite the journal event. Otherwise `eventId`
cites the hearing alone. The feed, play items, recap and notebook keep the caption separate
from the actor’s `hearingCause` (`act` and `commandId`). Pass the item’s `eventIds` to
`play_why` to read that cause again. A witness can still see the act separately.
In sealed rounds each hearing uses the actor of its order. Reading the list leaves it intact. This grants no inspector access.
Every successful visitor look includes `moves`, the number of changes of room on this history since joining.
It starts at zero. Repeating a crossing or being moved counts even in darkness. Refusals and staying put do not.

In darkness look returns `Darkness`, `It is too dark to see.`, no entities and
only marked or remembered ways. A way taken or its paired return names the last
known destination in looks, act descriptions and the reading of players’ words. Inventory uses the same public handles and lit groups as movement.

Under the command lock, the visitor adapter takes every visitor from the locked state
and checks each listener with `visitor_authorized`.
The application adjusts the moving listener’s room before settling the act.
The historical reader checks the requesting visitor under their own ceiling.
The historical reader verifies and projects `visitor.hearing` records in
partition order, limiting parent history to the fork cut and historical reads to
the requested sequence. Flames are shared. Discoveries, crossings and projected
sound changes belong to the authenticated identity.

Only the scoped history query and the append containing private visitor facts
use a transaction-local evidence ceiling. The adapter restores the caller’s
ceiling after each query and rolls back on failure. The journal retains every
event and the receipt retains every canonical ID. Visitor responses and exact
retries omit private envelopes, including hearings caused for other listeners.
