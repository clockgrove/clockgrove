# Living HTTP calls

Use these paths on the world's runtime origin for a shared world or a private world. Send JSON
with `Content-Type: application/json` and `Authorization: Bearer <credential>` unless
specified otherwise. Keep the player's trusted bearer or guest credential private.

- **IDs** means the four fields `tenantId`, `worldId`, `timelineId`, `spaceId`.
- **Scope** adds `version: 1` to those IDs. “Scope plus” puts fields beside the IDs.
  `{scope, …}` nests the versioned scope under `scope`. A question mark marks optional fields.
- Use the player's current persona and membership with `runtime:world-command` and
  `public_scene` unless another grant is given. “Observe” means `runtime:world-observe`.
  Calls marked **watchers** also accept a watcher with Observe.
- Expect 200 JSON unless specified. Check the HTTP status and read `error` and any
  `reason`. See the [refusal guide](refusals.md) for recovery. Common failures include 400 malformed input, 401 failed authentication,
  403 insufficient access, 404 missing space, 409 conflict or world refusal
  (`{ok:false,code,reason}` on visitor reads), 413 oversized body and 503 unavailable.
  Follow `Retry-After` on `world_catching_up`. Text may be [held for review](../personal-details.md).

Limits below follow the [route handlers](../../../apps/runtime/src/routes/groups/),
[guest issuer](../../../apps/runtime/src/guest-shared.ts) and linked contracts.

## POST /v1/guests/guest

Send `{}` without authorization for a guest identity. Save the 201 answer
`{token,scope,narrator}` (scope here contains just the IDs). To get a token for a
private world as the same guest, use the guest bearer and `{world}` with the
destination IDs (`tenantId` optional). Returns 201 `{token}`. Maximum 8 KiB.
Invalid world or body gives 400, invalid token 401, guests disabled 403.

## GET /v1/guests/guest

Send the guest bearer alone. Returns `issuer, subject, audience, issuedAt, expiresAt,
scope, town, narrator`. A revoked or invalid token gives 401, guests disabled 403.

## POST /v1/guests/passes

Send `{}` with the guest bearer for the current shared world or private world. A
[pass](../../../apps/runtime/src/guest-tools/pass.ts) returns `{pass,expiresAt}`
with an ISO expiry. Show the five words only to this player. They work once for
ten minutes and replace any previous pass. Invalid tokens give 401. Nonguests,
closed admission and lost membership give 403.

## POST /v1/guests/carry-on

Send `{pass,endOld?}` without credentials. A bearer here gives 400. A valid
[transfer](../../../apps/runtime/src/guest-shared.ts) returns `{token,scope,narrator}`
for the same visitor, preserving watcher status. Scope contains only the IDs.
Set `endOld: true` only to revoke the issuing token. A used, expired or replaced
pass or a changed stay gives 403 `pass-refused`.

## POST /v1/runtime/guests/join

Send the IDs alone, optionally with `privateEntry: true` for private entry
([2,048 bytes](../../../apps/runtime/src/guest-admission.ts)). The bearer identifies
the guest to admit or the member to check. Returns `{principalId,personaId}`.
A scope mismatch gives 400, closed admission or no visitor 403, a full world 409.
Submit `visitor.join` through commands to enter play.

## POST /v1/runtime/play

Guests send their play token as bearer. Members send their account bearer and include
their play destination as `token` in the body. Send an empty object (plus any member
token) for `play_look`, or include `action`, `words` or `retry` for `play_act`.
The answer is the tool's structured result including the look, new items, open
acts in `may` and, when acting, the outcome. Check that outcome before acting again.
A pending act may have committed. The `content` array carries accompanying text, pictures and sound in delivery order.

## POST /v1/runtime/visitors/state

The scene includes the view fields, a `news` object and, for players, a `command`
object under one authorization. Watchers receive no command identity. A player
without `runtime:world-observe` receives empty news and cannot consume or
replay perceptions. Use
`remember: false` when preparing a command to leave the opening unclaimed.
Before joining, that response may include a refused view alongside the identity needed to join.

### View

Send scope. **Watchers** can read it. Returns `ok, spaceId, name, description, exits,
entities` and any visible details, `leader` and first `opening`. Show that opening
first. An inaccessible location gives 409. Use exit names as shown.

### Perceptions

By default `news` shows unread perceptions without advancing. Add `consume: true` to advance. **Watchers** start at their
first look. Add `entering: true` alone on entry. To revisit history, give just one selector instead of consuming.

- `eventIds` is a nonempty list of citations to open. Check `unknownEventIndexes`.
- `changedThings` is a nonempty list of thing IDs. Check `change`.
- `after` is a nonnegative integer position. Continue from `next`.
- `latest` is 1–100. Optionally give `before` from `earlier` (positive decimal string),
  `at` (recap event ID or `"last"`, players only), or `attempts: true`. Never combine these.

Returns `version, perceived, speech, items`, possibly `opening, earlier, past, attempts`
and selector results. Keep `items[].eventIds` for citations and `private` items with
that player. Invalid combinations give 400. [Perception reads](../../../apps/runtime/src/guest-perceptions.ts)

### Command identity

The `command` object contains scope with `worldMembershipId, personaId, routingEpoch, authorityEpoch,
partitionRevision`. Epochs and revision are decimal strings. Add `revision: "stored"`
for preview without catch-up or `revision: false` to omit the revision. Refresh before
acting after a conflict.

Add one of these for the player's own play, as kept by the play tools. The answer omits
the revision unless you ask for `"stored"`.

| Field | Answer |
| --- | --- |
| `assists`: true or false to [switch hints and suggested acts](play/play_hint.md), or `"read"` | `assists` |
| `recent`: 1–50, optionally with the last `earlierAct` as `beforeAct` | `acts`, oldest first, each with `kind`, `operands` and `outcome`, and `earlierAct` when more remain |
| `refusalId`: from an act's answer | `refusal` with the same three fields, absent when the player has none by that ID |

Any other value or combination gives 400.

## POST /v1/runtime/commands

Send the IDs plus `schemaVersion: 1, requireVisitorIdentity: true, routingEpoch,
authorityEpoch, command`. Use the context above and [canonical command format](../runtime-world-commands.md).
The [visitor command](../../../apps/runtime/src/guest-tools/shared-play.ts) carries
`schemaVersion: 1, commandId, type, target, expected, issuedAt, context, attribution, payload`.
Bind membership, persona and effective actor to the visitor. Use the current
`expected.partitionRevision` for movement. See [actions and payloads](../visitor-anchors.md).

Decode the canonical receipt for `outcome, value, events`. Expect 200 committed,
202 waiting, 403 denied or 409 rejected. Retry an uncertain submission with identical
bytes. Reusing an ID for different input gives `command_id_reused`.

## POST /v1/runtime/visitors/preview

Send the same visitor command. Returns `status` of `accepted`, `confirm` or `refused`,
with `refusal: {code,reason}` for the latter two. Preview reserves nothing and never
confirms. Submission checks again.

## POST /v1/runtime/visitors/world

Send scope. **Watchers** can read it. Returns scope, `time, undo, acts, ready` and
where applicable `gameScore, assists, needs, refused, withheld, refusedSenses,
holdChoices, steppedOut`. Watchers get empty `acts`. Use this with the look to
offer choices. [World read](../../../apps/runtime/src/world-commands.ts)

## POST /v1/runtime/visitors/map

Send scope. Returns scope and `places` with the visitor's known places and perceived
ways. Unknown destinations may be missing.

## POST /v1/runtime/visitors/away

Send scope on return. Read `away`, either null when there is nothing to tell or
`{since,lines}` about the player's things, plots and people. `since` is their last
action time in world milliseconds as a string. The [account](../../../apps/runtime/src/visitor-away.ts)
keeps the latest 64 lines.

## POST /v1/runtime/visitors/events

Send `{scope,name,cursor,maxEvents}`. Begin with `cursor: null`, then echo the last
processed cursor. The [reader](../../../apps/runtime/src/guest-perceptions.ts) accepts
1–1,000 events. A bad name, limit or cursor gives 403. Returns
`{events:[{eventId,timestamp,data}],cursor,truncated,hasMore}`. Read again while
`hasMore`. Look again after truncation.

- `visitor.perception`, `visitor.media` and `visitor.outcome` start live and deliver at most one item,
  media handle or private outcome per page. Their cursors follow that player across places.
- `visitor.speech`, `visitor.arrived`, `visitor.left` and `visitor.place` follow audible
  speech, people and place changes. Their cursors belong to that membership and scope.

See [event data](visitor-events.md). Polling leaves unread perceptions intact.

## POST /v1/runtime/guests/talk

Use Observe as a player. Send scope plus `actorId, messageId, text` to a resident in
the same room. Keep the message ID on retry. Send nonblank text up to
[1,024 UTF-8 bytes](../../../packages/contracts/src/conversations.ts).
[Talk](../guest-talk.md) returns `{version,said,referral?,reply,code?,act?,reason?,disclosure?}`.
Show a `referral`'s `text` and `resource` first: it is help for the person, not part of the story.
Others can hear both lines. A null reply can mean refusal even if the player spoke.
When moderation blocks a turn, show the `reason` to the guest and use the
[refusal code](refusals.md#request-and-service-errors) to decide what to do next.

## POST /v1/runtime/visitors/games

Send scope. Returns `playing, ended, invitations, mayStart, over` from the player's
view. A null `over` means the world has no final outcome yet.

## POST /v1/runtime/visitors/hint

Send scope with optional `gameId`, `level` (`nudge`, `pointer`, `answer`) and boolean
`preview`, or scope plus `backTo` alone for a visited place. Returns `{ok:true,hint}`
or 409 with the reason. Mixing the two forms gives 400.

## POST /v1/runtime/visitors/hint-history

Use Observe and scope, optionally adding the last `earlier` as `before` (decimal
string). Returns [up to 50](../../../packages/persistence/src/postgres-hints.ts)
`history` entries and `earlier` when more remain. Requires membership and persona.

## POST /v1/runtime/visitors/mutes

Send `{scope}` for the caller’s [private list](play/play_muted.md). Add `personId` and
`muted` together to mute a player (`true`) or undo it (`false`). Returns the updated
`{private: true, muted: [{id, name}]}`. Muting yourself or an unknown player returns 422.

## POST /v1/runtime/visitors/notebook

Send `{scope,about?,before?}` or replace `about` with `thing`. Names or IDs must be
nonblank and at most 256 characters. The [notebook](../notebook.md) returns
`{version,entries,earlier?,partial?}`, up to 100 oldest first on the latest page.
Pass `earlier` as `before` unchanged. For damage send `{scope,damage:true}` alone.
For a comic send `{scope,thing,why}` with true or its 64-digit lowercase hex key.
Incompatible filters give 400. A refused read gives 409.

## POST /v1/runtime/visitors/left

Send `{scope,target,before?}` with a thing ID or name of 1–256 characters.
Returns `ok, thing, by, at, text, causes` for a reachable [media item](../player-media.md).
Unknown placement gives null `by` and `at`. Read 20 causes at a time by passing
`earlier` as `before` (1–18 decimal digits). A refused lookup gives 409.

## POST /v1/runtime/visitors/plot

Send `{scope,plotId?,since?}`. Omit the ID (maximum 512 characters) for your own
plot. If you have none, expect `plot:null` with `open, growers, offers`.
Use decimal world milliseconds for `since` as a string, up to 19
digits without leading zeros. Returns `ok, plot, report` with crop details and
`report.since` and the latest [64 lines](../../../apps/runtime/src/visitor-plot.ts).
An inaccessible plot gives 409.

## POST /v1/runtime/visitors/turn

Send `{scope,turnMedia,presents?}`. **Watchers** may read. `presents` describes app
support (`text` by default, `pictures`, `sound` or `both`). Read `content` and any
`answer`. Missing media can give empty content. A refused turn gives 409.

- Choose `pictures`, `sound`, `both`, `available`, `painting`, `strip`, `preferred`
  or `radio` (optional `clip` of 64 lowercase hex digits).
- To save preferences send `{scope,turnMedia:"choices",pictures?,sound?}` with
  booleans as a player. Returns the saved settings.
- For [recollections](../../../apps/runtime/src/turn-recollections.ts), `board` accepts
  `gameId?, before?`. `review` needs `gameId, actor, from, until` with `0 ≤ from < until`.
  `memory` needs conversation access and `sessionId, sequence, source`.

## POST /v1/runtime/visitors/media-search

Send scope plus nonblank `words`. Returns `status, message` and on success up to
[10 ranked candidates](../../../packages/application/src/visitor/media-search.ts).
Check for `status: "unavailable"` even on 200.

## POST /v1/runtime/visitors/news

Use Observe. Send `{scope,change?}` within 4,096 bytes. Omit `change` to read.
Set any of `on, kinds, timeZone, quietHours, limit, handle`. [World news](../world-news.md)
returns the agreement with `used` and `offered`. A refused change gives 400
`news-refused` with a reason.

## POST /v1/runtime/visitors/news/address

Use Observe. Send `{scope}` to check eligibility, add `register` with an MCP-sealed
address (1–8,192 characters) or `end` with its ID (1–64). Maximum 16 KiB.
Returns `status` of `may, registered, ended, none` or 409 `full`.
[Unverified addresses](../../../apps/runtime/src/world-news.ts) give 403.

## POST /v1/runtime/guests/model-reports

Send `{scope,operation,report,act?,commandId?,status?,code?}`. **Watchers** may
report, as may guests with only private world entry. Here `scope` contains **only the four IDs**.
The [route](../../../apps/runtime/src/routes/groups/models.ts) allows 256 KiB including forwarded scope and outcome.
Above 64 KiB it omits player words and keeps usage, marking the words with `wordsWithheldReason: "too_long"`. Use nonempty strings without
NUL and nonnegative integer counts, byte sizes and timings.

- For `operation`, use `play_` followed by lowercase letters, digits or underscores,
  or `not-understood` with `report.words`. Send
  `report: {reportId,tool,app,version,modelCalls,words?,elapsedMs?,answerBytes?}`
  with a UUID `reportId` and string `version`.
- Each call in `modelCalls` needs `feature, requestedModel, servedModel, inputTokens,
  outputTokens, costUsd, latencyMs, firstTextMs`. Use a nonnegative dollar cost.
  The served model, cost and first-text time may each be null. Optional fields are boolean `failed`
  and `input: {privacyClass,text}` with `conversation` or `private_cognition`.
- To append send only `{scope,operation:"append",report}` with the original `reportId`,
  a UUID `batchId`, `modelCalls` and optional `elapsedMs, answerBytes`. An empty array
  requires at least one measurement. Keep IDs stable across retries.

Returns `reportId`. With `act:"leave",status:"departing"` use the returned `leaveId`
for departure. Invalid [reports](../../../apps/runtime/src/living-reports.ts) give
400 and a missing caller-owned report on append gives 403.

## POST /v1/runtime/private-worlds/list

Use `runtime:private-world-entry` and shared world scope. Returns `worlds` with names,
destination IDs, keeper, last visit and any watcher flag. The [private world
routes](../../../apps/runtime/src/private-worlds.ts) from list through rule take
at most 4,096 bytes. Keys, invitation strings and individual IDs in their extra
fields take 1–256 characters.

## POST /v1/runtime/private-worlds/start

Use `runtime:private-world-entry` and shared world scope plus a stable `key`, optional
`entry` (`invited` by default, `anyone` or `one`) and optional `time` (`own` or `play`).
Returns `world, worldName, as, entry` and possibly `invitation, validUntil`. Conflicting
key reuse gives 409. To [restart or give up](../private-worlds.md), send shared world scope
plus `operation` (`restart` or `give-up`) and `privateWorldId`. When `status` is
`confirm`, show the question before repeating with `confirmation`. A refused change gives 409.

## POST /v1/runtime/private-worlds/enter

Use `runtime:private-world-entry` and shared world scope with exactly one of `invitation`
or `privateWorldId`. Returns `world, worldName, as, entry`. A denied entry gives
403 `player-removed` or `not-invited`. Check any `why` before retrying.

## POST /v1/runtime/private-worlds/roster

Send the current world's scope. Returns `roster` with IDs, names and leadership.
The leader also sees watchers. Nonplayers can receive 403 `not-playing`.

## POST /v1/runtime/private-worlds/invite

As leader send private scope with optional `kind` (`play` by default or `watch`),
boolean `singleUse`, and `personId` for an addressed play invitation. Returns
`kind, invitation, validUntil`. Set `withdraw: true` to end invitations of that kind
and receive `{kind,withdrawn:true}`. Expect 403 for missing authority or 409 for a
full, ended or one-person world.

## POST /v1/runtime/private-worlds/remove

Send scope plus `personId` as leader or shared world owner. Returns `{removed:true}` or
403 `removal-refused`. Removal ends the player's stay and outstanding invitations.

## POST /v1/runtime/private-worlds/leave

Use Observe with scope and optional `leaveId` to stop watching. Returns `{left:true}`
or 409 `not-watching`. Players submit `visitor.leave` through commands.

## POST /v1/runtime/private-worlds/carryover

Send private scope plus `gameId, text` and optional `operation` (64 lowercase hex
digits). The writing can reach later players. Returns `{ok:true}` or 409
`writing-refused` after text checks.

## POST /v1/runtime/private-worlds/rule

As shared world owner send shared world scope plus `worldsPerPerson` and optional `guestLimit,
guestIdleDays, personIdleDays`. Use integers from 1 to 100,000. Returns `{ok:true}`.
Invalid counts give 400.

## POST /v1/runtime/private-worlds/inspect

Use `runtime:world-inspect` and `operator_evidence` in every shared world space. Send shared world
scope with optional `limit` (1–100, default 50) and `cursor` from `nextCursor`.
Returns [worlds and activity](../private-worlds.md#inspecting-worlds-started-here).
Stop at null. For [owner events](../../../apps/runtime/src/owner-worlds.ts) replace
`cursor` with `event: {kind,after,idleMs?}`. Use `started`, `won`, `ended` or
`idle` (only this needs positive `idleMs`), and null or `{at,position}` for `after`.
The event page gives `events, next, hasMore`. Start with null for a checkpoint,
then pass `next` as `after`. Two cursors give 400. Inspection is audited and rate limited.

## POST /v1/runtime/media/status

Use Observe and scope for the following [player media calls](../player-media.md#routes)
through appeal-status. Disabled uploads can give 503 `media_uploads_off`.
Status returns `notice, agreed, uploads` with the latest 20 uploads first.

## POST /v1/runtime/media/consent

As a signed-in player send scope plus `agree` set to the notice version or false
to withdraw. Returns `agreed` or 409 `media_notice_changed` with a fresh notice.

## POST /v1/runtime/media/send

After consent, put scope fields and `kind` in the URL query and send raw file
bytes. A `photo` may be up to 25 MiB and `sound` up to 10 MiB. Returns
`{upload,words?,kept?,appealToken?}`. Missing files give 400, oversized files 413.
Check the upload outcome for screening refusals.

## POST /v1/runtime/media/collect

Send scope plus `uploadId`. Returns the upload and any available words and retention
details, or 404 `media_upload_not_found`.

## POST /v1/runtime/media/open

Send scope plus your play `event` and optional `presents` as for turn. Returns
`{kind,words,file?,assetId?,reason?}` or 404 `media_not_opened`. Request bytes
separately when `file` is true.

## POST /v1/runtime/media/file

Send scope plus `event` or `item` and optional `presents`. Returns file bytes after
checking access again. Expect JSON on 403, 404 or 502.

## POST /v1/runtime/media/erase

As sender or authorized owner send scope plus one of `item, thing, uploadId`.
Returns `{erased:true,thing?}`, 409 `media_still_checking` or 404 `media_item_not_found`.

## POST /v1/runtime/media/appeal

Send scope plus the sender's `appealToken`. Opens the appeal and returns `status`,
or 404 `media_appeal_not_found`.

## POST /v1/runtime/media/appeal-status

Send scope plus `appealToken` to read `status` without opening an appeal.
Unknown appeals give 404.

## POST /v1/runtime/media/owner

Use the dedicated [media owner](../../../apps/runtime/src/player-media-owner.ts)
bearer on the server. It selects the shared world and its private worlds. Send `version: 1`
and `op` without scope. Invalid credentials give 401 and malformed input 400.

- `report` returns the [media report](../player-media.md) including paintings,
  sounds and any provider refusal.
- `decide` needs `appealToken` and `decision` (`upheld` or `overturned`). Returns
  that decision in `status` or 404 for an unknown appeal.
- `erase` needs `item`. Returns 202 `{queued:true}` or 404 for an unknown item.
