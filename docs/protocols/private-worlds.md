# Private worlds

A person starts a [world](../world-and-play.md#world) of their own from a town's pack, alone or with
friends they invite. It is an ordinary world. Its acts, storage, rules, characters, Talk, media,
`why` and owner's views are the town's code and routes, used with the private world's scope. Its players read why through
[what they perceived](mcp/http.md#perceptions). Only three
things differ: who may enter, that its clock may rest, stop or move with play, and that a player may
[take back their last act](undo.md).
Each place that tells one kind of world from another gives its reasons in a JSON array under
`scripts/world-kinds/`. Use the source path followed by `.json` for TypeScript or by
`/<object>.json` for SQL. `scripts/check-world-kinds.mjs` checks for missing and stale reasons.

Code: `apps/runtime/src/private-worlds.ts`, `db/schema/28_world_entry.sql`. Birth, how many worlds a
person may keep and when an idle one is deleted: [kept worlds](kept-worlds.md).

## First play

For a new guest, the MCP door admits the guest and checks the caller and request budget on one
runtime connection. The cold check also brings the town inputs. Birth includes keeper entry and
the invitation. An invited player enters in place of birth. The place uses the resulting membership
and command preparation to load, save and read on its own connection. The save includes any
initial clock controls. If the first join is refused after birth, the door starts the clock
and schedules the alarm so the keeper can continue with the returned token. The opening, news, actions and game goals come from that first look.
Independent reactions follow the reply. A lost reply leaves the saved world reachable by the
same principal and start key.

## Over HTTP

Each body has `version: 1`, a scope and the fields below. The caller needs `runtime:world-command` in
the scope. For `list`, `start` and `enter` alone, `runtime:private-world-entry` suffices. For `list`, `start`, `enter` and `rule` the scope is the town's; for `invite` and `carryover`, the private world's. For `roster`, `remove` and `leave`, name the world concerned.

| `POST /v1/runtime/private-worlds/…` | Fields | Answer |
| --- | --- | --- |
| `list` | none | `worlds` with name, worldId, timelineId, spaceId, keeper, lastVisit and `watching: true` for a watcher |
| `roster` | none | `roster` with id, name and leader in join order. The leader also gets watchers, with `watching: true` |
| `start` | `key`, `entry?`, `time?` | `world` (its scope), `worldName`, `as`, `entry`, `invitation` and `validUntil` unless alone |
| `start` | `operation`, `privateWorldId`, `confirmation?` | See below |
| `enter` | `invitation` or `privateWorldId` | `world`, `worldName`, `as`, `entry` |
| `carryover` | `gameId`, `text` | `ok` |
| `invite` | `kind?`, `withdraw?` | `kind`, plus `invitation` and `validUntil` or `withdrawn: true` |
| `remove` | `personId` | `removed` |
| `leave` | none | `left`. Ends the caller's own watch and needs `runtime:world-observe`. Players send `visitor.leave` |
| `rule` | `worldsPerPerson`, `guestIdleDays?`, `personIdleDays?`, `guestLimit?` | `ok` |

- `entry` says who may enter: `anyone` with entry rights, those `invited` (the default), or `one`
  person, who gets no invitation.
- `time` is `own` or `play`, where the pack [leaves it open](time-with-play.md#which-worlds-have-it).
- The same person and `key` get the same world again, with a new invitation only while leading. With another `time` they
  are refused.
- Each play or watch invitation lasts 24 hours, until the UTC instant in `validUntil`. Only its digest is kept with the issue details.
  Repeating a start key replaces the start invitation. Other invitations coexist. Set `singleUse: true` for one admission.
  Withdrawal ends all of that kind. Existing members stay. A full world refuses new play invitations
  (`world-full`). A stopped game refuses both kinds (`world-over`). Earlier invitations still work and
  joining players see `over` and `gameOver`. A refused join, including a name rejected before recording the command, cancels a newcomer's membership and releases any single-use reservation.
  Retry with the invitation and town token. Whoever reserved a single-use invitation can finish an interrupted join with it.
  A refused `invitation` says `why`: `lapsed`, `withdrawn`, `used`, `cancelled` by a removal, `addressed` to someone else or `unknown`.
  Ended invitations are kept for this until a day after their 24 hours, then deleted when the next is issued.
- A player can send `permanent: true` on `visitor.leave` to give up return rights across all places. Another player must remain to lead.
  Even with `anyone`, only a play invitation issued after departure admits that person again.
  Their token still identifies them when presenting the new invitation. Someone already away can send it too.
- Leaving for good and being removed end the stay in every place. Whoever returns keeps their name and persona
  id and starts with nothing learned, no tiredness and fresh needs. What they held lies where they stood. What
  they owned is nobody's, and permissions they gave or got, their skip permission, hint setting, media agreement
  and saved point end. The owner's journal rows show it as `departure {personaId, forGood, by?}`, with `by` the
  remover's persona id. An ordinary leave keeps all of this.
  A starter who left for good and repeats the start key is refused with `world-left`.
- Only the leader may invite or remove another player by persona id. The starter leads until leaving.
  Then the earliest remaining joiner leads, counting from each player's latest join. Stepping out
  preserves that place. The original keeper still spends the quota slot. A player's look gives
  `leader` with `id`, `name` and, for the leader, a `notice`. Refusals name the leader to other players.
  Town removal stays with the owner. Removal ends all invitations. Even in an open world the removed player needs a later single-use play invitation addressed to their persona with `personId`.
- `rule` is the town owner's. Until it is set, nobody may start a world. A hosted world can have its
  [environment](../runbooks/infrastructure.md#private-worlds) set it at each deploy instead.

Refusals: 409 `world-start-rule-unset`, `world-limit-reached`, `time-not-offered`, `key-used`, `world-left` or `one-person`; 403 `not-invited`, which
doesn't say why of a `privateWorldId`, or `not-yours`; 409 `not-watching`.

## Starting again or giving up

Use the town scope and the world's ID. Send `operation: "restart"` or `"give-up"` in place of
the start key. Show the returned `question` to the player. Only on yes, repeat the request
with the returned `confirmation`. A new request by the keeper replaces the question.
A stale confirmation or an unauthorized request gets 409 `change-refused`.

- Restart returns a normal start from the same pack with the original entry and time choices,
  in the same quota slot. Everyone loses the previous play. Use the new scope and invitations.
  If the answer was lost, the keeper can repeat the same confirmation for the same world.
  This returns the active replacement with a new invitation where applicable.
  If the pack has changed, 409 `pack-changed` leaves the original world intact.
- If the keeper gets `status: "waiting"`, each other player must ask for restart on the same
  world and confirm with their own answer. This returns `agreed`. The keeper repeats their
  confirmation to finish. Further play, including conversation, or a change of players requires a fresh question.
  Watchers and overseeing owners have no vote. Until they agree, each player's look shows
  `restart: { askedBy, privateWorldId, answer }`, and one who is away and agreed to `skip`
  [news](world-news.md#what-a-world-offers) gets one signal.
- Give-up returns `given-up`. Only the keeper confirms. Everyone loses access immediately.
  The [expiry sweep](kept-worlds.md#expiry) deletes the contents.

## Inspecting worlds started here

Post the town scope and `version: 1` to `/v1/runtime/private-worlds/inspect`. This separate
owner read requires `runtime:world-inspect` and `operator_evidence` in every town space. The run inspector
rate limit applies and the audit records `agent-runs` with entry `private-worlds`.

The Worker also writes `clockgrove.inspection_outcomes` before releasing an inspection.
This operator record covers every owner read and setting on this page, copy requests, `why`,
flashbacks, view traces and resident histories, including refused requests. Player list and roster reads
record only refusals. Unknown principals or unresolved targets are null. A listing
names the town and returned worlds. Page bounds, cursor fingerprints, call IDs and
disclosure decisions survive world expiry without retaining the content. Both this record
and the inspector admission audit survive branch retirement and stay for the life
of the target world plus 90 days after deletion. Without a resolved world the
90 days start at access. Physical branch removal, world deletion and unresolved
accesses strip admission space, command and entry details except fixed agent-runs
operation tags. Scheduled snapshot maintenance drains due rows even if nobody
reads again, checking a one-second budget between batches of 100 per table.

`worlds` lists ready private worlds still available, newest play first, then descending
world ID. Set `limit` from 1 to 100 (default 50). Pass `nextCursor` as `cursor` until null.
New play can move a world ahead of the cursor. Each row gives

- `startedAtMs` and `lastPlayedAtMs` in Unix milliseconds, counting player membership,
  guest visits and allowed player acts.
- `playerPseudonym`, four words for the starter, stable within this town.
- `status` of `playing` until a game stops the world, then `won` if a human player won,
  otherwise `ended`.
- `cost.knownCostMicrousd` and `cost.unknownCalls` across the live timeline.
- `scope` for [model costs](model-costs.md) or the owner's `/v1/runtime/journal`.
  Both check the reader's rights again in that world.

## The owner's calls

Each takes the scope that the list above gives for a world, and the owner's bearer. The page linked gives its
fields, answers, refusals and limits. Reads count toward the run inspector's rate limit.

| `POST /v1/runtime/…` | What it does |
| --- | --- |
| `private-worlds/inspect` | Lists the worlds started here, [above](#inspecting-worlds-started-here). [`private.*` events](mcp/owner-events.md) tell of a start, an ending and a quiet world. |
| `journal`, `causal-chain`, `why/counterfactual` | [The record](living-yard-observation.md), an act's receipt with its rule and inner ids, and what would have happened otherwise |
| `runs/search`, `runs/inspect`, `model-calls/search` | [Runs, model calls and app reports](runs.md) with their text, or why it is withheld |
| `model-costs/query` | [Costs](model-costs.md) by feature, day and world |
| `model-calls/rerun`, `model-calls/rerun-budget` | [Trying a recorded call again](model-costs.md#preview-a-recorded-model-call), within a limit |
| `previews/point`, `previews/fork`, `previews/close` | [A copy at an earlier point](timelines.md#opening-an-earlier-point), for whoever started the world |
| `world-mode` | [Pausing or restricting](usage.md#world-modes) |
| `usage/query`, `usage/budget`, `usage/admission-hook`, `usage/webhook` | [Usage, budgets and the hook](usage.md), set on the town |
| `usage/referee` | [The allowance for free-form words](visitor-anchors.md) |

## Leaving a writing

After a [declared ending](../../packages/world-pack-sdk/docs/visitor-policy/games.md), offer the
player a choice. To decline, send nothing. To share with strangers, post the finished game's
instance id (such as `game-1`) and the player's words, even if the ending stopped the clock.
Only the first consenting participant can leave a writing. The usual visitor writing screens,
moderator queue and mute apply. A paused or read-only town or private world refuses publication. A missing offer, an ineligible writer, a second submission or
text beyond the offer's limit gets 409 `writing-refused`.

A new private world records the most recent writings for each ending from its town and pack
content hash, oldest first. Visitor looks and scene descriptions show them in the declared
space. Each birth stores the words and destination until that world expires. Expiry of the
source removes the writing from future births. Reopening a receiving world or replaying an
arrival still shows the original selection.

## Over `/mcp`

Guests and signed-in players use `play_start`, `play_join`, `play_invite`, `play_remove` and `play_leave`
([guest play](mcp/guest-play.md)). The first two answer with a token bound to that world,
and every `play_*` tool then plays there. The binding is only a hint: the world lets in only someone
who has entered it. For a member the bearer authenticates each call. The returned token selects the destination for that member only. Guests can also use a pass.
`play_worlds` privately lists their joined town and active private worlds, latest visit first, including temporary
step-outs and journeys between places. Reading a recap or notebook counts as a visit without clearing unread events.
A choice or guest pass resumes at the current place, including after following another player. Leaving, removal and surrender take worlds off the list. Only companions a look reveals
are named. Use `play_join` with the listed `worldName` to return. Each world's three words
derive from its identity. Introduce the world by `title` when present. The private
`worldNamePurpose` labels `worldName` as a lookup key. Mention the three words only to
save or find that world again. The first suggestion in `howTo` comes from the game's
`about`, then the opening, then an available conversation, exit or examination.
A declared world title takes precedence over a game name. Once the world stops,
`howTo` repeats the ending notice and offers no first step.
A limit refusal also pairs each kept world's name with its ID for give-up. Members also have `world_start`, `world_enter`, `world_invite` and `play_remove`, which take
the HTTP fields.

## Who is there

Entering copies town memberships. A private-only guest has only entry authority in town.
Inside the private world they receive guest visitor rights, limited to observation for watchers. A person may
enter at any time, and [leave](visitor-anchors.md#leaving) at any time.

The town's owners oversee it from the start: they have their views of the town there, but are not in
it, and act or talk there only once invited or if `anyone` may enter.

A watcher stands at the pack's entry place and perceives what anyone standing there would. They can
do no act and talk to nobody, are not seen, and take no player's place. Only the leader learns who watches, and can remove them like a player.
A watcher's `play_leave` ends their watch. An open watch invitation lets them back. An owner who watches keeps
their views. An invitation to play makes either a player.

A play invitation asks `skipQuestion` at entry. Where time moves with play, ask the player whether
others may skip ahead without them. Pass their boolean `allowSkip` with `visitor.join` (guest
`play_join`). Omission leaves their choice alone, initially no permission. They can
[change it](time-with-play.md#waiting) at any time.

How many may play is the pack's [`maximumPlayers`](../../packages/world-pack-sdk/docs/visitor-policy/guests.md), the
same in any of its worlds.

Each member may ask for [news](world-news.md) of the world while they are away.

## Its clock

Where the pack or the starter says so, [time moves with play](time-with-play.md). Otherwise a new
world takes the town's clock speed and slowest speed, and runs if the town's does. When nobody has entered or
acted for an hour its alarm rests, unless a member waits to be told of
[news](world-news.md#telling-a-storyteller-that-has-gone) its time can bring. Entering, reading it as a visitor, connecting to the scene or acting
wakes it, and it catches up as any world does after a gap: with the events and state it would have had
if someone had been there. A visitor's act or read is answered only after that; with too much due for
one call, the answer is 503 `world_catching_up`, and asking again goes on. A town never rests.

The pack may say that a [game's ending](../../packages/domain/docs/games.md#an-ending-in-the-world)
stops the world. Then a private world's clock pauses and its acts are refused. A town goes on.

## The operator's limits

These are set for the town and hold in every world started from it:

- [Budgets](usage.md#budgets), the admission hook and the shared referee's allowance are spent
  together by the town and its private worlds. They cannot be set on a private world. The
  [check for a person in crisis](usage.md#admission-before-spend) alone goes on, at its own small cost, when they are
  spent or refuse.
- A town that is [paused or restricted](usage.md#world-modes) is so in its private worlds. One of them
  may also have a mode alone; then what either mode refuses is refused.
- Moderation terms are copied when a world starts and whenever the town's change.

## Before arrival

When the installed pack has an [opening run](kept-worlds.md), the owner's journal window
containing `WorldGenesisCreated` includes `opening` beside the events. Each source has the
same world-specific event ID that characters remember, a time, kernel call and event type.
Rule effects include the recorded firing's command, rule and trigger. These sources have
no player journal sequence.

Use that birth command or an opening event ID with Why. The receipt is the private birth's.
The additional history requires `runtime:world-inspect` and `operator_evidence` alongside
ordinary scene access. The causal inspector also accepts the source event ID. Character research gets only public Why for the birth, even when the speaker can inspect the opening.
Flashback, visitor perceptions and guest reads begin at arrival. A visitor can ask a witness in Talk
under that character's ordinary recall and disclosure policy.
