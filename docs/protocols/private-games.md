# Private games over HTTP

The local world serves [private games](../../packages/simulator/docs/private-game.md) from its
visitor pack at `/v1/private-games`. Each game begins at genesis. No action changes the shared world.
A deployed world serves the same player routes when it is set up for them; see [Hosted](#hosted).

Run `pnpm dev:world --pack <directory>` with a pack that declares a visitor policy.
The service starts from the seeded pack. The first visitor policy's optional `game`
defines points, ranks and the win condition. Without a win condition, play is open-ended.
Packs without a visitor policy serve only the existing shared routes.

## Expeditions

A pack declaring `game.expedition` is played on the same routes too. `move` goes through an exit,
`pickup` takes the light or the treasure, `light` and `extinguish` tend the carried light,
named as their `target` (another target is refused `unusable`), `refill` with the light as `target`
and the source's place name as `from` fills it there (offered among `actions` at the source; `use`
does not refill), and `wait` spends a turn, as `pour` and `hold` with a `targetId` do. Every expedition answer carries `lightLeft`: the
light's `id` and `name`, the `left` and the `capacity`. When the light falls to a third of its
capacity, rounded up, `sounds` say so once ("The lantern is burning low: 2 of 6 left."), and on the
turn it burns its last, "The lantern goes out." Taking the treasure while the light is out is
refused `too-dark`.
An action that would kill the player is refused `confirm` with the warning as its reason and
takes no turn. Sending the same action again confirms it; any other action cancels the warning
first, a refused one (a referee action answered `referee-off` included) or undo too, and the
journal keeps that cancellation for resume and replay. Only accepted actions count as active turns, up to the
simulator's limit; dropped things show in `look.entities` where they lie. Answers carry the hazard's warnings in `sounds`; `score` is 1 once the treasure is home.

## Characters

A pack declaring `game.cave`, such as [Bellwater](../../examples/world-packs/bellwater/README.md),
is played on the same routes as any private game. Each game is its own copy of the cave. A cave
whose `game.visitors.maximum` is more than one is played together with the invitations, routes
and `/mcp` tools of [Play together](#play-together). Bellwater declares two. The hermit and the
tinker act by the pack's fixed choices unless the installation allows live choices.

A cave's answer carries [`light`](#play) like any other: `daylight` in a room not marked dark,
`lantern` in a dark room while the player holds the lit lantern, otherwise `dark`. Send
`extinguish` with the held lantern as its `target` to put it out (another target is refused
`unusable`, one not carried `not-held`). It is offered wherever `light` is. The lantern burns
only for the visitor who holds it. `pour`, and `hold` with a `targetId`, work as in
[any game](../../packages/simulator/docs/private-game.md#elements-in-caves-and-expeditions), and
`restore` at home puts back a thing that burned to ash.

With live choices (a local world given a gateway key and `--spend-cap`), each character choice
an action meets is asked of the model before the turn is stored, within the spending cap. The
model is given the name of the visitor who acted (their own, else `Visitor N` as `people` shows
them, never a guest id) and only what that character perceived: each accepted act of a visitor
in its own place, seen where the place is lit, otherwise heard from "Someone". A
refused, failed or invalid answer falls back to the fixed choice. The turn's journal entry records
every choice, so resume and replay never call a model. An answer adds `explanations`, one line
per choice and routine behind the turn, live or fixed, such as
`bellwater.tinker (Model choice): Leave everything in place.` or, with models off,
`bellwater.hermit (Models off, using the fallback): …`. That is the operator's view, which an
inspecting owner keeps; a player's lines name characters and say only what they perceived. Send `GET /why?decisions=N` for the
`{explanations}` of the action at journal position `N` (a perception's `cause`); an action with
nothing to explain answers 404 `unknown-event`. A retried `actionId` the game already stored, or
one still being chosen, answers 409 `duplicate-action` before any character is asked. When another turn is stored while
a character chooses, the action is refused with `board-changed` and nothing changes. A
character's speech and acts are perceived by every visitor in its place.

Any private game can have characters, a cave's beside its own hermit and tinker, and an
expedition's beside its light and treasure. A pack's
[visitor policy](../../packages/world-pack-sdk/docs/visitors.md) declares `game.characters`. Each
character stands at its place. `people` lists those in the player's place as `kind: "inhabitant"`,
and `talk`, `hush` and `shove` are offered there. In a pack without characters, each is refused
`unknown-character`.

`talk` takes `characterId` and `topic`, the player's question in plain words of at most 1000
characters; a longer one is refused `invalid-action`. Talking to a character in the player's place
takes one turn; one elsewhere is refused `not-present`. The answer's `speech` holds the reply as
`{speaker, text}`. The reply draws only on what that character perceived in this game and what the
pack says they knew. A character perceives each accepted act of a visitor in its own place: by
sight where the place is lit, by hearing in the dark. It perceives nothing elsewhere, and never a
thing's description or what the player found. The prompt calls a visitor "the visitor", or
"visitor 1", "visitor 2" and so on in a shared game, where the character remembers each by name;
no name or guest id reaches a model. The turn's journal entry stores the reply's words and their source: `model`,
or `fallback` with why (`off`, `budget` or `failed`), as the talk action's `reply` in
`GET /journal`; a submitted action carrying `reply` is refused. Resume, undo, copies and replay give the
same words and never call a model. With no model, a spent budget or a failed call, the character
answers the pack's `unavailable` line and play goes on. A local world given a gateway key and
`--spend-cap` asks its model gateway for the reply before the turn is stored, never inside the
game's transaction, as one world-attributed call within the cap; a keyed act already stored is
answered from its record without a call. When the game changed what the character would be
asked while the model answered (an undo, or another visitor's turn there), the act is refused 409
`game-changed` and nothing is stored. A local world without a key replies with that line
(`off`); a hosted world asks as [Hosted](#hosted) describes. A reply changes nothing: no thing moves and no point is earned.
In a cave, a pack character's talk follows the same path and leaves the cave as it was:
the tinker does not walk. A character there sees an act in its room when the room is daylit or
a visitor's lantern burns there, and otherwise hears it. Every visitor in its room hears the reply.

`shove` pushes the character `characterId` here, a deed it and whoever else saw it remember, and
`hush` asks it not to tell anyone what it knows of the player; its `speech` says whether it will.
Each takes one turn and calls no model. A character may [act on what it
believes](../../packages/simulator/docs/private-game.md#word-of-deeds) in a talk: the journaled
`reply` then carries `act`, and `fetched` for a fetch. A thing a character guards is refused
`guarded`. A cave or an expedition has neither act.

Every answer lists `people`: each person the player perceives now, as `{id, name, kind}` with
`kind` `visitor` or `inhabitant`, never the player (`[]` in packs without characters). An
answer adds `speech`, the `{speaker, text}` lines heard during that turn, when someone spoke;
a refusal has none. Use `talk`, `say`, `give` and `wait` from the action table below.

Each named character, thing and space in an answer (`people`, speakers, the `look` and its
entities, `inventory` and `found`) carries `proper: true` or `article` next to its name when
the pack [declared how the name reads](../../packages/world-pack-sdk/docs/visitors.md), and
nothing otherwise.

After each accepted action the journal holds one `perception` entry, `{kind, cause, perception}`,
for each thing the player noticed in their room: a character's speech (`speech`), act (`act`),
the tinker's arrival or departure (`arrived`, `left`) and the player's own `say`, from a speaker named
`you`. `cause` is the position of the action. In a game whose author turned fire on, a fire's light, smoke
or sound reaching the player as it begins, or as they come to one already burning, is `{kind: "fire", sense, text}`, `sense` being `sight`,
`smell` or `hearing` ([fire, water, heat and cold](../../packages/simulator/docs/private-game.md#fire-water-heat-and-cold)).

Send `GET /perceptions?after=N&waitMs=M` to follow them. It answers
`{perceptions: [{position, cause, perception}]}` for each perception entry after position `N`
(default 0), in journal order. When there is none and `M` (0 to 30000, default 0) is positive,
the wait ends at the next perception or after `M` milliseconds (then `[]`). A turn with nothing
for the player, such as a refusal, wakes the wait, which reads again and waits on to the same
deadline, fixed when the request arrived. Each read after a wake checks the credential and the owner's inspection grant anew and
records its own read call. Any other parameter returns 400 `invalid-query`.

An inspecting owner without conversation access reads the player's own words as `redacted`: the
text of a `say` perception and action, a `talk` topic and a `referee` action's description
(a refused one's journaled cancellation kept), in this feed, the journal, the recap,
event explanations and a copy of the game, as on the calls route.

When the pack declares a [narrator](../../packages/world-pack-sdk/docs/visitors.md#narrator),
every answer includes `narrator`. Use the client SDK to list `narrator.voices` and resolve the
player's preferred ID.

```ts
import { selectNarratorVoice } from "@clockgrove/client";

const voice = selectNarratorVoice(answer.narrator, preferredId);
```

Keep the preference local to the player. A missing or unknown ID selects the pack's
default. Use the voice only for presentation. All facts come from the rest of the answer.

## Start and resume

Send `POST /v1/private-games` with no body. The response contains `answer`, `identity`
(with `issuer` and `subject`) and a guest bearer `token`. It also has `opening` when the
visitor policy gives one; show it before the first place. A cave or expedition adds its stated
`goal` in words (a copy has neither). Save both `answer.gameId` and the
token. The world's dedicated guest issuer signs it for 365 days so a local campaign can span
sessions. Treat it as a secret. It grants no shared-world membership.

Alternatively, start with `Authorization: Bearer <token>` from a trusted personal issuer.
You play as that visitor and receive no new token. For every subsequent request, use the
bearer header with a current token for the same issuer and subject. The opaque `guestId`
identifies that pair in play. Missing or invalid credentials return HTTP 401. Reading an unknown
game or another player's game returns 403 `authorization_refused`. Play commands on either return
404 `unknown-game`. The local world owner can inspect any game. Only its player can change it.

A guest game expires after 14 days of inactivity and a game started with another trusted
personal issuer expires after 365 days. Each authenticated read or action by the player
restarts that interval, including a refused action. At the next authenticated private-game
access in that world, the server deletes expired games and their journals before serving
the request. Inspection by another viewer does not extend the lifetime. Expired games
receive the same responses as unknown games.

### Carry on in another app

A guest can go on as the same visitor in another app, or play from two at once, with a pass: five
plain words that work once, for ten minutes. An invitation lets its holder join as a new visitor.
A pass lets its holder carry on as the one who asked, so show it to that player alone.

- `POST /v1/private-games/passes` with the guest's token and `{"gameId"?}` answers
  `{pass, expiresAt}` (ISO time). With `gameId` the pass carries them into that game; without it,
  into the world's shared space ([guest shared play](mcp.md#guest-shared-play)). Each guest has one
  live pass, so a new one replaces the last. Only a digest is stored. Refusals: 401
  `invalid-token`; 403 `not-a-guest` for a visitor of another trusted issuer, who signs in to the
  other app instead; 404 `unknown-game` for a game they are not in; 403 `guests-not-shared`
  without `gameId` in a world that does not let guests share its space.
- `POST /v1/private-games/carry-on` with `{"pass", "endOld"?}` and no credential answers a game's
  pass with what [joining](#play-together) answers, for the same visitor where they stand now: the
  same `identity` and a new `token`. It answers the shared space's pass with
  `{token, scope, narrator}`, as `POST /v1/private-games/guest` does. Letter case, spaces and
  punctuation between the words do not matter. A used, replaced, expired or unknown pass, or one to
  a game its visitor is no longer in, answers the same 403
  `{"error":"pass-refused","reason":"This pass can't be used."}`.

The token that asked for the pass keeps working. `"endOld": true` ends that token, and no other of
the visitor's: from then on it answers 401 `invalid-token` everywhere, the shared space included.
Carrying on counts as the visitor's access: it restarts the 14-day interval and records a call. A
finished game can still be carried on, to read it. The client calls are
`PrivateGameClient.pass(gameId, token)`, with `undefined` for the shared space, and
`PrivateGameClient.carryOn(pass, {endOld?})`, which answers either shape: `answer` marks a game's,
`scope` the shared space's.

### Programs that play for guests

A [storyteller](mcp.md#guest-play)'s program starts a guest's game and later resumes it from the
game's id alone over `/mcp`; there is no HTTP route for it. It sends `Clockgrove-Program: <token>` on
every `/mcp` request: a token from one of the world's trusted issuers, with no identity link needed;
not a service caller, not a guest token. It is not `Authorization`, which selects a member's tools,
nor a tool argument, which a model would see. Its `start_game` then also takes `agree:["harm"]`
([agreement](#play-together)), and it alone is offered:

- `resume_game {gameId}` picks up a game this program started, as the same guest:
  `{gameId,narrator,token,answer,assists?,howTo,suggestions}`.

A resume counts as the guest's access: it restarts the 14-day interval and records a call. Each
token is fresh: keep it in memory only and store just `gameId`. Refusals: 401 `untrusted-host`
("This world does not trust the caller."), from `start_game` too; 403 `not-host` ("Only the program
that started this game can resume it."), also for unknown, expired or another program's games; 409
`game-finished` ("This game has ended."). Without the header a caller is an ordinary guest.

## Play together

A pack's `game.visitors.maximum` (default 1, at most 8; an expedition holds one) lets
several visitors share one game, a cave's included. A start may send `{"name": "Ada"}`: how other
visitors see you. A refused name answers 400 `name-invalid` or `name-taken` with the simulator's
`reason`, and a name in an expedition 409 `single-visitor`.

Where the pack declares `"harm": true`, a start, join or copy must also send
`"agree": ["harm"]`; without it the answer is 400 `harm-not-agreed`, before any game is read.
`agree` holds nothing but `"harm"`. The journal's `started` and `joined` entries keep `agreed`.
The client's `start`, `join` and `copy` take `{agree}`.

- `POST /v1/private-games/{gameId}/invitations` with `{}` answers `{invitation, expiresAt}`
  (ISO time, 24 hours on). Only the visitor who leads the game may invite: another member gets 403 `not-starter`
  and anyone else 404 `unknown-game` with a reason. A full, won or one-visitor game answers 409 `game-full`,
  `game-finished` or `single-visitor`. Outstanding invitations never exceed the open seats; a
  new one past that withdraws the oldest. The invitation is a secret, stored only as a digest.
- `POST /v1/private-games/{gameId}/invitations/withdraw` with `{"invitation"}` answers
  `{"withdrawn": true}`, or 404 `unknown-invitation` for one not waiting to be used. Only the
  leading visitor may withdraw.
- `POST /v1/private-games/join` with `{"invitation", "name"?}` authenticates as a start does
  (no credential returns a guest token) and answers what a start answers, for the joiner at
  the entry. An invitation works once. A used, withdrawn, expired or unknown invitation, or a
  game with no room left, answers the same 403
  `{"error":"invitation-refused","reason":"This invitation can't be used."}`. A game already
  won or out of turns answers 409 `game-finished`, as its invitations do. A member of the
  game answers 409 `already-member`, which keeps the game alive, and the invitation stays usable.

Every refusal is `{error, reason}`. Any member's request keeps the game alive, and the game
counts once toward the world's 1,024. Each member plays and reads as their own visitor: the
answer, look, journal, recap, why and perceptions hold only their own entries, at their own
positions, with their own refusals and assists. Once someone joined, the perceptions feed also
holds `{kind: "heard" | "won", text}`; undo, start-over and restart answer the current answer
with refusal `shared-game`, recording nothing; and the owner's copy answers 409 `shared-game`.
A referee ruling still applies when the game moved meanwhile if the caller's menu is unchanged.
`POST /{gameId}/act?contested=1` acts only when every id it names was in the caller's own view
after any turn since they joined, whoever took it, and another member's turn since the caller's last made the action
impossible, so its refusal names that change; otherwise it answers 422
`unknown-id` and records nothing. Event cursors count the caller's own journal.

An answer's `people` lists the other visitors in your place as `{id, name, kind: "visitor"}`.
The id is a handle for this game, never their guest id. `say` is heard word for word by
everyone in the place. `whisper` with `personId` and `text` reaches only that visitor in the
same place. Their entry is marked `private: true`, and others there perceive that a whisper
happened. `give` with `characterId` set to a visitor's handle offers them a carried thing, as an
ask that waits for their yes ([together](#together)). The giver keeps it until they `accept`
with `help: "give"` and its `objectId`. Then the pack's `give` rule and their body decide it again.
A thing that cannot be given is refused when it is offered, and so is one borne with another or
held for one (`busy`). A thing taken that they never found is theirs to know and set down. Not
waiting for a yes: set it down and
the other can pick it up. The perceptions feed also holds `arrived`, `left`, `act`,
`speech` and `light` entries for what the visitor could see or hear in their place. Acts
appear only when the place is lit.

### Together

People in one place can do what one cannot ([together](../../packages/kernel/docs/together.md)).
Each act names the other by their `personId` in `people`, a visitor's handle or a character's id:

- `lift` with `objectId` asks them to lift a loose thing with you;
- `hold` with `objectId` asks them to hold a thing you carry;
- `leg-up` with `exit` asks them for a leg up through a `high` way;
- `steady` with `exit` asks them to steady a `steady` way.

Nothing touches another visitor's body or hands until they answer `accept` with your
`personId`, the ask's `help`, and its `objectId` or `exit`. A thing they never found is listed
in their `together` by the ask's own `objectId` (`ask-` and a number), so their yes is to that ask
alone, and a refused yes never names it. A yes to an ask since changed is
refused `not-asked`. `decline` says no. The ask reaches their feed as an `act`, and both answers
list it in `together` as `{kind, person, help, objectId?, exit?, text}`, the thing by each one's
handle: `asked` for an ask waiting on you, `asking` for
yours, and `with` for help in force. A character answers at once. It helps when its kind's body
can, and refuses `declined` in its own words otherwise.

On a yes, a lift takes the thing up between you. Either one's `move` takes both through the way,
and the partner's feed says so. A hold moves the thing into their hands. A leg up takes you
through the way while they stay. A steadied way holds while they stay there.

`let-go` ends all of it for you and withdraws your ask. A lifted thing is set down where you
stand. A held thing goes back to its owner if they are there and can carry it, and is set down
otherwise. An ask lapses when either of you moves away. A visitor leaving, or removed after they
stop answering, sets down what they bore and what others held for them. The one left behind is told so in their feed.

### Leaving and removal

The visitor who leads the game is its earliest present member: the starter, and once the
starter leaves, whoever joined first among those still in it. Only they invite, withdraw and
remove.

- `POST /v1/private-games/{gameId}/leave` with `{}` answers `{"left": true}`. It takes no turn.
  What the visitor held lies where they stood, their finds and remembered passages go with them,
  their seat frees for a new invitation and the game goes on. The only visitor present gets 409
  `last-visitor`: the game needs someone in it, so a game for one never offers leaving.
- `POST /v1/private-games/{gameId}/remove` with `{"personId"}`, another visitor's handle from
  `people`, answers `{"removed": true}` and works as that visitor's leaving. Another member gets
  403 `not-starter`; the caller's own handle or one naming nobody in the game 404 `unknown-visitor`.

The journal records `{kind: "left", guestId, by?}`, `by` naming the remover. A visitor who left
or was removed is no longer a member: their token reaches the game as a stranger's does (404
`unknown-game` for play, 403 for reads), and their guest id never joins it again. Undo and start
over stay refused after others leave.

### Calling things back

At the world's entry place, `act` with `{"kind": "recall", "objectId"}` calls back a thing
another present visitor holds, named by its pack id or its name. It takes a turn and returns
the thing to where the game first had it, with whatever it holds. The holder's feed gets
`{kind: "recalled", text}` ("The Hammer left you: Ada called it back.") and the journal
`{kind: "recalled", cause, text}`. Anywhere else the refusal is `not-at-entry`; a thing no other
visitor holds is `not-held`, and one that cannot go back now `unavailable`, as is one borne
together or held for another ([together](#together)). A game nobody joined
refuses recall `policy-denied`.

## Bring a photo or recording

Where the pack's [bringing rules](../../packages/world-pack-sdk/docs/visitors.md#bringing-photographs-and-recordings)
allow it and the world has a [media desk](media-desk.md), hosted or in `pnpm dev:world`, a player
brings their own photo or recording into their game. The desk's routes are the shared world's
([Routes](media-desk.md#routes)) at `POST /v1/private-games/{gameId}/media/{route}`, `route` being
`status`, `consent`, `ticket`, `report`, `receipt`, `collect`, `link` or `erase`, with the same
bodies without the four scope ids: `{"version": 1, …}`. Over `/mcp` they are `game_media`,
`game_media_page`, `game_media_bring` and `game_media_delete`. A world without a desk answers 503
`media_desk_off`. Caves and expeditions take nothing in, so they give no ticket.

The desk knows a player as `game:<game id>:<player id>`, so an item and its receipt belong to one
game. The rules' `perVisitor` and `worldTotal` count within that game.

`act` with `{"kind": "bring", "item"}`, `item` being the caller's own item that passed, puts the
new thing in their hands, at the cost of a turn. It is then carried, hidden, put down and given
like any other. Another's item, or an unknown or deleted one, is refused `absent`; one already in
the game `unavailable`. `{"kind": "play", "objectId"}` shows the photograph or plays the recording
to everyone there. The answer has `media: {objectId, medium, mediaId, words?}` and the others' feed
`{kind: "media", person, text, medium, mediaId, words?}`. Refusals: `not-media`, `too-dark`,
`unplayable`, `no-player`. A character there may later quote the words when it
[talks](../../packages/simulator/docs/private-game.md#brought-photos-and-recordings).

The game's store keeps the words apart from the journal and adds them, cut to 4,000 characters, as
an answer leaves. The journal, kept answers and call records hold only the ids, who brought it,
where, and the words' SHA-256.

**Delete it.** `POST …/media/erase` with `item` or `thing`, for whoever brought it, also after they
left the game, or the world's owner: in a deployed world the caller whose verified token's mapped
`role` claim is `owner`, in `pnpm dev:world` its owner. Anyone else gets 404 `media_item_not_found`
and nothing is erased. The desk erases the file first; if it doesn't confirm, the answer is 502
`media_desk_unreachable` and all stays as it was. Then one transaction:

- erases the words;
- takes the thing out of every turn, so no undo brings it back, takes no turn itself, and works in
  a finished game;
- journals `{kind: "withdrawn", objectId, by}`, `by` being `bringer` or `owner`, and tells the
  bringer and whoever held it;
- erases the inputs of every model call an app reported since the item came, or reports later for a
  call already made, as they may quote the words. Their costs stay.

What a character already said stays in the journal, but no later prompt draws on it. The answer is
`{"erased": true, "thing": "withdrawn"}`, without `thing` for an item never brought in.

**When the game expires**, its words go with it in the same transaction, and each file the desk
still keeps is queued. The desk is asked until it confirms, after a minute, then twice as long each
time up to a day. A page upload the player never collected is looked up 23 hours after its ticket and
erased too. The Durable Object's alarm does this hosted; the running process, once a minute, in
`pnpm dev:world`.

An item has one owner, so the world owner's copy of a game something was brought into answers 409
`media-brought`.

## News while away

A visitor can agree once that the world may tell them when there is news while they are away. It is
off until they turn it on. `GET /v1/private-games/{gameId}/news` answers their own agreement, and
`POST` with any of its fields changes those and answers the same:

| Field | Meaning |
| --- | --- |
| `on` | Whether signals may be sent. Turning off keeps the other choices. |
| `kinds` | The kinds they want, from `offered`; needed to turn it on. |
| `timeZone` | Their IANA time zone, or null. |
| `quietHours` | Null, or `{startMinute, endMinute}` from their local midnight. Needs a time zone. Equal values disable it. |
| `limit` | The most signals this game ever sends them, 1 to 256 (default 14: one a day for a guest game's 14 idle days). It cannot go below `used`. |
| `handle` | Null, or where their app wants signals: opaque text of at most 256 bytes, [screened](sensitive-text.md) as all text is and otherwise never read. |
| `used` | Signals sent or waiting so far. Read-only. |
| `offered` | The kinds this world has, as `{kind, description}`. Read-only. |

A game for several visitors offers `letter` (words for them alone), `speech`, `visitor` (someone
came or left), `act` and `outcome`. A pack that declares rounds offers `turn`. In any other game
nothing happens while its player is away, so it offers nothing and cannot be turned on. A change that
cannot be made answers 400 `news-refused` with its `reason`, and one of the wrong shape 400
`invalid-body`.

The agreement covers every app they play from. It is stored beside the game, never in its journal or
call records, and no other visitor, nor the world owner, can read it. It is deleted with the game, or
when they leave it.

The store's `signal(gameId, viewer, kind, eventId)` decides whether they may be told of one event.
The engine's [delivery policy](channels.md#governed-outbound-delivery) (`evaluateDeliveryPolicy`)
decides, with the agreement as its consent, so a signal in quiet hours is `delayed`. Ask again with
the same `eventId` to settle it. If the agreement changed meanwhile it is refused for good, as
`consent_changed`. Approved and delayed signals count toward `limit`; refused ones do not. Nothing sends signals yet.

## List retained games

Send `GET /v1/private-games` with the linked world owner's bearer token. The same
grants as the [model cost read](#model-costs) apply. A nonowner receives 403
`forbidden`. A missing bearer token yields 401. Every attempt records a `list`
entry in `read_audit` with no game ID. Listing never extends a game's lifetime.

The response has `games` and `nextCursor`. Games appear in descending order of
`lastActiveAtMs`, then descending `gameId` for ties. Each entry contains:

- `gameId`, `startedAtMs` and `lastActiveAtMs`. Times are Unix milliseconds.
  Activity follows the player's expiry refreshes described above.
- `turn`, the active turn number, and `status`. A win gives `won`, reaching the
  active turn limit without a win gives `ended`, and other games are `playing`.
- `playerPseudonym`, stable for the same player within this world. The list
  contains no principal IDs, guest IDs or player text.
- `cost` with the game's accumulated `knownCostMicrousd` and `unknownCalls`
  from [model costs](#model-costs). Each is an integer or a decimal string
  for large values. The known cost is a lower bound when any costs are unknown.

Omit `cursor` for the first page. Set `limit` to an integer from 1 to 100
(default 50). Pass the opaque `nextCursor` as the next request's URL-encoded
`cursor` until it is null. Each page reads live data after the previous page's
last sort key. New activity can move a game ahead of that key, so restart from
the first page to refresh the list. Invalid paging parameters yield 400.

[Owner MCP events](mcp.md#owner-events) use the same audited list route with
only an `events` query parameter. Its JSON object supplies `type`, `idleSeconds`
(null except for inactivity) and `after` (null to start at head, then the previous
`next` position). The response includes entry `scope`, `next` and up to 100
`events` with `gameId`, `sequence` and `at` in Unix milliseconds. Creation and
player activity record transitions in the game transaction. Undo preserves a
win, and renewed play preserves earlier idle crossings. Records expire with the game.

## Copy a recorded game

With the world owner's bearer token, send `POST /v1/private-games/{gameId}/copy` with
only `{"position":1}` in the JSON body (with `agree`, under [Play together](#play-together)), replacing `1` with the desired journal position.
The response has the same `answer`, `identity` and `token` as a guest start, with a fresh
game ID and guest identity. Use the returned token and `answer.gameId` to play the copy.
`@clockgrove/client`'s `PrivateGameClient.copy(gameId, ownerToken, position)` sends it and
decodes the response as a start.
It counts as one game and expires after 14 days of guest inactivity. Copying records an
inspection without extending the original's lifetime or changing its journal or snapshot.

Position 1 selects `started`. Replay includes actions and controls through the selected
position, with each action's recorded character choices made again for the copy's guest. A turn is indivisible. Selecting an action or any hearing or point it caused
includes all consequences of that action. Refusals have no journal position, so the
copy starts with an empty refusal history. An expedition's fatal action that answered `confirm`,
and an action that cancelled such a warning, are journaled: the copy replays them, so a warning
pending at the selected position is pending in the copy too. The copy request is the first call on the new game.
It leaves the source game’s call history unchanged.

A nonowner or an unavailable game yields 403 `authorization_refused`. An integer outside
the journal yields 404 `unknown-event`. A malformed body yields 400 `invalid-body`.
The usual authentication, body size and game capacity limits apply.

## Play

Append the following paths to `/v1/private-games/{gameId}`. Responses are JSON. Of these play requests, send the JSON body shown below or an empty object for other POSTs. A game answer contains `gameId`, `guestId`, `turn`, `score`,
`outcome` (`playing` or `won`), `look`, `light` and `inventory`, and a private game's answer
`moves`: how many times the player has changed place so far, which tells a light change in the
dark from a move without naming the place. It may include `sounds`,
`changes`, `heardSince` (the sound changes others' actions made the player hear since their own last
action, with no word of who acted), `found`, `ruling`, `refusal` and, for a pack with plain facts, `facts`: each fact the
player's senses reach from here as `{subject, fact, senses, value, words}`, where `subject` is a
listed thing's id, a person's id or `here` for the place, `senses` lists `sight`, `touch`, `smell`,
`hearing` or `trying`, and `words` says it as a person would. A pack with `carrying` adds
`load`: `{band, words, effects}`, how laden the player is (`easy`, `heavy` or `too-much`) and
what that does (`noise`, `climb`, `squeeze`). Both the answer and `GET /score` include `maximumScore` for scored
games and `rank` when the player has reached a title's threshold. The highest qualifying
threshold wins. Games without points omit both optional fields and start at `score: 0`.
Hint costs still reduce that score.

Every answer, from start, act, resume, look, undo, restart and copy alike, says how the place
is lit. The engine decides `light` as exactly one of `daylight` (the place is not dark),
`lantern` (a dark place reached by a burning light source the player or the place carries) or
`dark` (nothing lights it). Any entity with `light: true` that burns counts as `lantern`: in
this repository the Bellwater lantern and the text-world fixture's torch, reed lamp and wax
type. An expedition has no place marked dark, so its answers are always `daylight`. Switch on `light`; never infer it from names or descriptions. It is part
of `PrivateGameAnswer`; decode a lone value with `decodePrivateGameLight`. The set is closed,
and a new value needs an owner decision.

| Request | Result |
| --- | --- |
| GET on the game itself | Current answer |
| GET /score | `score` and optional `maximumScore` and `rank` |
| GET /why-score | `{points}` with active awards and hint costs, each giving its cause position and event kind |
| GET /journal | `{journal, refusals}` with turn-zero start and superseded history |
| GET /recap | `{journal}` in the player's view |
| POST /assists | Send `{enabled: boolean}`. Returns `{assists: boolean}` |
| GET /way-back?place=NAME | Shortest `path` of `{exit, place}` steps to a visited room by name |
| GET /actions | `actions` accepted here now using perceived exits, items and inventory |
| GET /look | `{answer, place, exits, things, actions}`: the current answer, the place and the answer's exits as `{id, name, description}`, things in reach as `{id, name, description, carried}` including those found in the dark, and accepted actions. Not an assist |
| GET /hint | `{hint}` with a `move` action for the first visible exit, or `null` after a win or if no exit is visible |
| POST /hint | Send `{}` to request a pack hint. Returns `{hint: {level, text, cost}}` or `{refusal: {code, reason}}`. SDK: `PrivateGameClient.hint(gameId, token)` |
| GET /why | `{refusal}` with the last refusal's code and reason, or null |
| GET /why?event=N | `{event, cause?}` with the selected journal entry and its cause where recorded |
| GET /why?chain=ID | `{gameId, guestId, thing, steps}`: the [chain of causes](../../packages/simulator/docs/breakage.md#the-record-and-the-chain) behind a thing the answer shows, or one the player saw change, each step in words only if they perceived it, else `{kind: "missed"}`; any other thing is 404 `unknown-thing`. SDK: `whyChain(gameId, token, thing)`, drawn with `whyPanels` or [as a strip](../../apps/media-desk/docs/media-desk.md#why-strips) |
| GET /why?refusal=N | `{refusal}` for a past refusal, even after play continues |
| GET /history?thing=ID | `{changes, shows?}`: `thingHistory` of the thing's pack id (every change without `thing`) as the player may know it, each change's `cause` a position in their own journal. A part that fell is a `collapse` change with `after` (the change before it), `on` (the part it came to rest on, absent for the ground) and `place`, in the order they fell ([structures](../../packages/simulator/docs/structures.md)). SDK: `thingHistory(gameId, token, thing?)` |
| POST /act | Answer after one action. For a pack's [test of skill](../../packages/simulator/docs/private-game.md#tests-of-skill), the player's app sends `{"kind": "try", "result", "action"}` with `result` `good`, `fair` or `poor` and a `move`, `pickup`, `drop`, `put`, `use`, `listen`, `touch`, `light` or `extinguish` action; the answer adds `skill: {test, result, source, happens, words}`, and the journal's action entry `skill: {test, result, source}` |
| POST /undo | Answer after undoing the last active turn, including points and win |
| POST /start-over or POST /restart | Answer at turn zero under the same game id, retaining history |

Assists start off for every game, including copies. Call `PrivateGameClient.setAssists(gameId, token, true)`
to enable them. The setting survives undo, resume and restart. While enabled, every successful play
response includes `assists: true`, including refusals. Pass `false` to turn them off. When off, GET /hint
returns `{hint: null}` and POST /hint, GET /actions and GET /way-back refuse with `hints-off`.
A world that explicitly sets its hint policy to `off` keeps GET /hint null and refuses
POST /hint even after the player enables assists. These rules apply to local and hosted games.

Use `wayBack(gameId, token, place)` and `availableActions(gameId, token)` on the same client.
For duplicate names, pass `{ occurrence: 2 }` as the fourth argument to `wayBack`
(`&occurrence=2` over HTTP) to select the second distinct room with that name in first-visit order.
Routes follow visible exits and remembered passages, including paired returns in darkness,
between rooms visited since the last restart, including visits later undone.
The path is empty here and null for unknown, ambiguous or unreachable names. A route describes
the map even if a carried item prevents travel. Only the actions list checks current conditions.
No assist uses a model or takes a turn.

Positions in `journal` and `refusals` each start at one. An invalid selector returns 400
`invalid-query`, a missing position 404 `unknown-event`. The start, actions and controls
record the resulting room's visible name in `place` when available. The current answer's
`inventory` lists each carried thing, in object id order, as `{id, name, description}` with
the name's declared `proper` or `article` when the pack made one, the
same entry it would have in `look.entities` in the same light. In the light, each carried
member of a group gives its own entry, reading as the group's entry. A light source's entry in
`look.entities`, `inventory` and look's `things` carries `lit`, true while it burns for this
player, a group's entry while any of its lights burns, and a light in an open container is
listed with its `lit`; in a cave or an
expedition, only the game's own light can burn. Other entries have no `lit`.
A thing put in or on an open container (one that shows what it holds) is in `look.entities`
after the loose things, with `container: {id, name}` and the holder's `proper` or `article`,
naming what holds it as look shows that holder, for every player who sees that place, on the
answer that wins too. A shut container's contents, the dark and another place keep it out of
the look as they keep out anything else. A group's handle can repeat: one entry for its loose
members and one, with its `container`, for each holder of others. Taken back, it is in
`inventory` and gone from `look.entities`. The client SDK's `decodePrivateGameAnswer` and `/mcp` carry `container` as
they are. Lighting or putting out a light shows in the same answer,
in daylight too. Action entries show the submitted action with a normalized
kind. Hearing entries contain the change, text and cause. The host keeps raw sensory facts,
resolved targets and world state private. Reads never advance play. A control or an accepted
action clears the last refusal. Undo cannot cross a reset.

A player's look lists exits by name. In the dark, an answer's exits are the ones the player
can take there: a lit exit or a passage they remember crossing. GET /look's `exits` are always
the answer's exits. Every id in its `actions` is one the same look lists: a thing, an exit, a
person or the player's own id. Its `examine` names a thing in `things`, and examine answers
for every thing listed. Examine also takes a person's id, or no `objectId` for the place, and an
optional `sense` (`look`, the default, `touch`, `smell` or `listen`): it answers the facts that
sense reaches in words; looking at a thing or the place starts with its description.
`POST /{gameId}/act` takes the same examination and answers the current answer with its
`observation`, spending no turn; an id it does not show answers 422 `unknown-id`. It offers only the one of `light` and `extinguish` that would change
something. It lists `listen` and `touch` whenever the world accepts them or refuses them with
the pack's own reason (`state-condition`). The player sees public handles for perceived entities,
and can follow a score's `cause` with `/why?event=N` to see the action that earned it.
In a copy, the guest's reads, including `/why`, reflect only what the player perceived
during replay and subsequent play. Even for the owner, `/recap` and `/hint` use only
the player's view. The GET suggests an exit without consulting a solution.

POST /hint follows the [pack policy](../../packages/world-pack-sdk/docs/visitors.md#single-player-game).
It takes no turn. A missing or disabled policy returns `hints-off`. An exhausted route
returns `no-hint`. Neither refusal changes the game. Hints escalate from `nudge` to
`pointer` to `answer` and repeat the answer until progress. Each shown hint journals
a `hint-request` and a `hint` with its level, text, cost and request position as
`cause`. The score can go negative. The `/why-score` list includes
`{cause, cost, event: {kind: "hint"}}` for each active deduction. Undo keeps deductions
and starting over clears them.

An authored hint is shown unless a decision says it reveals something unseen; then the
pack's `unseen` text, or a default sentence, takes its place. The decision is given the hint
text, the names the player has seen and the names they have not, and answers yes or no.
Exact fast paths ask nothing: a hint naming an unseen ID, a game with nothing unseen, or a hint
whose every word is among the seen names. The verdict is journalled with its `hint-request`,
keyed by hint and discovery state, so a repeat in the same state, resume, copy and replay never
ask again. Journal reads show the request as `{kind: "hint-request"}` only. With no decision
model, a spent budget or a failed call, the name screen decides and nothing is recorded.
Walkthrough suggestions are never asked about.

The owner's other reads also show internal space IDs, exit destinations, damage event IDs where
present, point IDs and detailed score facts. Owner refusal explanations include `rule`.

A game credential does not grant world inspection. The engine refuses player ledger reads
with 403 `authorization_refused`, including the world journal, causal chain, world why,
run search and receipts (including model calls and stored prompts), context, decision
cognition and usage costs. Private game reads and refused player ledger reads leave a
`read_audit` record in the world's private SQLite database with the viewer digest,
game ID when applicable, operation and decision.

Send an action as one JSON object, for example `{"kind":"move","exit":"north"}`.
Use public handles for objects. All operands are strings.

| kind | Other fields |
| --- | --- |
| move | exit |
| pickup, drop | objectId |
| put | objectId, containerId |
| use | toolId, targetId, use (strike, pry, open or consume) |
| light, extinguish | target |
| refill | target (the carried light), from (the source's place name, in an expedition) |
| listen, touch | none |
| referee | action (free text), optional toolId, optional targetId |
| talk | characterId, optional topic |
| shove, hush | characterId |
| say | text (at most 1000 characters) |
| whisper | personId, text (at most 1000 characters) |
| give | objectId, characterId |
| wait | none |
| pour | objectId (a carried holder), optional into (a holder or thing within reach) |
| hold | objectId (a carried thing, a lit light say), targetId; with a personId instead, see lift |
| recall | objectId (a game someone joined, at the entry; a cave's home) |
| deposit | objectId (a cave's treasure, at home; `drop` there only sets a thing down) |
| unfasten, fasten | target (an exit here or a thing's handle), optional word (at most 64 characters) |
| force | target, optional toolId (a carried tool; one that pries doubles the push) |
| brace | objectId (a carried thing), exit (here) |
| teach | knowHow (an id the player holds), to (a person id or character id here) |
| learn | knowHow, from (a character id here) |
| read | objectId (a thing in reach that holds know-how) |
| rest | none (a game with tiredness only) |
| lift, hold | objectId, personId ([together](#together)) |
| leg-up, steady | exit, personId |
| accept | personId (the visitor who asked), help (`give` for a gift), objectId or exit (as `together` lists the ask) |
| decline | personId (the visitor who asked) |
| let-go | none |
| show, pass | pieceId (one the player holds), personId (a visitor here) |
| play | pieceId |
| hit | toolId (a carried tool), targetId (a thing, or a visitor's person id where harm is allowed) |
| mend | targetId, materialId, toolId |
| bar | objectId, targetId |
| claim | objectId |
| allow | objectId, personId (the visitor the claimer lets damage it) |
| restore | objectId (a broken or burned thing's or fallen part's pack id or name; the starter only; in a cave, a burned thing, any visitor from home, or from anywhere once a game someone joined is won or out of turns) |

The last six play [breakage](../../packages/simulator/docs/breakage.md): their refusals are the
simulator's codes and reasons. In a game that allows harm, an answer carries `hurt` (`bruised` or
`hurt`) once the player's body is harmed.

In a game with [know-how](../../packages/simulator/docs/private-game.md#know-how-and-tiredness),
an answer carries `knowHow`: `{id, name, cause}` for each thing the player knows, the cause
`taught` (optional `by`, the teacher), `read` (optional `thing`) or `worked-out` (optional `by`,
the deed; a sound by its kind only). In a game with tiredness, it carries `tiredness`:
`{level, limit}`.

In a game with [holdings](../../packages/simulator/docs/private-game.md#holdings), it carries
`holding`: `{pieces: [{id, name, description?}], others?: [{id, name, count}]}`, the player's own
pieces and, where the pack lets others count them, how many each visitor beside them holds. An act
the pack needs a piece for is refused `needs-piece`.

In a game with [fastenings](../../packages/simulator/docs/private-game.md#fastenings), a lit
answer also carries `fastenings`: `{target, kind, condition, words}` for each one in view.

Once the player is authenticated, every string in a request body, the `Clockgrove-Call` note and
every query value except `actionId` is screened for card numbers and secrets. A hit answers 422
`sensitive-text` with no turn, refusal entry or call record ([sensitive text](sensitive-text.md)).

After that screen and the body's validation, and before any referee call or store write, text
others will hear waits for the [personal-details](personal-details.md#private-games) judge: `say`
and `whisper` text and a `talk` topic, in a game with more than one visitor or with a character
where the visitor is. A held act records nothing: no turn, refusal entry, journal entry, perception
or call record, and a keyed act keeps no answer under its `actionId`, so the resend with the ticket
goes ahead. The `actionId` stays reserved while the judge decides: a retry under it meanwhile
answers `duplicate-action`. An `actionId` the game already committed answers `duplicate-action`
without being judged.
Other text, and a `referee` action's text in every game, is judged in the background.

An accepted action advances exactly one turn. A legal request the game refuses still returns
HTTP 200 with `refusal.code` and a sentence in `refusal.reason`. It appends to the refusal list without changing the turn
or the journal. A newer engine may add codes, so `@clockgrove/client` decodes a code it does not
know as a refusal with its raw `code`, its `reason` and `unknownCode: true`. In every game,
cave and expedition included, `light` on a burning light is refused `light-unchanged` ("The
lantern is already lit.") and so is `extinguish` on one already out ("The lantern is not lit.").
The codes are as follows.

| Rule family | Codes |
| --- | --- |
| Progress | `won`, `turn-limit` |
| Travel | `not-joined`, `unknown-space`, `no-exit`, `too-dark`, `entry-denied` |
| Discovery | `unknown-target`, `group`, `not-light`, `light-unchanged` |
| State conditions | `state-condition` |
| Mobility and policy | `policy-denied`, `unavailable`, `anchored`, `space-only`, `invalid-crossing`, `wrong-placement`, `not-held`, `inaccessible`, `full` |
| Tool use | `unknown-use`, `same-object`, `tool-unreachable`, `target-unreachable`, `tool-unsupported`, `target-unsupported`, `missing-physics`, `unusable`, `already-opened` |
| Referee | `no-effect`, `referee-off`, `referee-budget`, `referee-unavailable` |

A player can send `{"kind":"referee","action":"Unlock the gate with the key."}`, in their own
words and in any language.
The text must be 1 to 512 UTF-16 units, nonblank, well formed and free of NUL.
With words alone, the referee gets one closed list of what the player could do where they stand,
in ordinary games, caves and expeditions alike:

- `{kind: "act", act}`: every act the player could name there, before the rules decide it:
  every kind in the table above that the game has something for, except `referee` itself and
  `say`, `whisper`, a fastening's `word` and a talk's `topic`, whose words are the player's own to
  send. Each names its tool, target, thing, container, person or exit by the public ID that act
  takes. A way out is described by what the player sees of it, its lock included, and never by
  what they have not found. Every way can be forced, whether or not something unseen holds it, and
  a claimer can `allow` damage to what they claimed from wherever they stand.
- `{kind: "examine", sense, objectId?}`: looking closely (`look`), touching, smelling or listening
  to the place, each thing in view or carried, and each person.
- In an ordinary game, discoveries and legal marks as before. The menu also includes objects the
  player has discovered, even by touch in the dark, while they remain within reach.

The menu's `scene` names the place, things and people the offers name. Supply `toolId` or
`targetId` to ask only about marks with that tool or target, or both to specify the pair; then an
empty menu refuses `no-effect` without a model call. Private games exclude destruction, killing
and uses or strikes that require confirmation, as marks and as acts. Gifts go to other visitors
here, talk to inhabitants, and at the entry a thing another visitor holds can be recalled by
name; said and whispered words are never chosen for the player.

The model picks one label of that list, or `none`. It sees the player's text only as data inside
the decision's state, and the runtime maps its label back to the offer; a label outside the list
refuses `referee-unavailable`. Rules then decide what happens: an `act` is played exactly as the
player naming it would play it, so it changes the world only as that act would, a guard refuses it
in the author's own words, and the journal records that named act. An `examine` answers what that
sense tells, as `{"kind":"examine"}` does. `none` refuses `no-effect` with "Nothing you can do here
matches that. Try one of the actions look lists." A refusal of any kind takes no turn; an accepted
act takes one, as the named act does, and a mark or discovery takes one even when nothing changed.
The answer carries `ruling: {changed, reason, act?, examined?, mark?, toolId?, targetId?,
disclosure}`: an act's ruling names the `act` played; an examination's `examined` names its
`sense` and `objectId` (none for the place), and its `reason` is what the sense told. A chosen
`talk` asks the character as the named talk does, in caves and expeditions too. Long descriptions
are shortened, then left out, in the model's decision until it fits, then what each kind of act
does is said once and ids go by short references; no act it lists is left out. A place so full that ids and names
alone are too many refuses `referee-unavailable` with no model call and no turn. An inferred
mark records both public IDs. The `disclosure` is `{voiceMode: "interpreted", text: "AI decision"}`.
The journal entry and `/why?event=N` show the named act, or for a mark or discovery the original
action and its ruling. Undo, replay and copies reuse what was recorded without a model.

For local play, `world dev --referee-script rulings.json` or `runLocalWorld` with
`refereeScript` uses a record keyed by exact action text, for example
`{"Unlock the gate with the key.":{"kind":"act","act":{"kind":"move","exit":"stairs"}}}` or
`{"Scratch the desk with the hammer.":{"kind":"mark","grade":1,"toolId":"beacon.hammer","targetId":"beacon.desk"}}`.
An entry may instead be a list of rulings, answered in order for that text, its last repeating.
The script takes precedence over the gateway and needs no key. A missing entry or a
choice outside the current menu refuses `referee-unavailable` without spending a turn.
Without a script, the local world asks the model (alias `private.referee`) only with a gateway key
(`VERCEL_AI_GATEWAY_API_KEY`) and `--spend-cap`, shared with cave choices. Without them, the action
is refused `referee-off`. The hosted Worker's referee is described under [Hosted](#hosted). A
spent cap refuses `referee-budget` and a failed or invalid decision `referee-unavailable`. Named
actions work whatever the referee answers. If the game moved while the model decided, the request
returns 409 `game-changed` and the ruling is discarded. Once someone joined, only a move that
changes what the referee was asked does so; one that makes the action impossible refuses it as
any act is refused, naming the change. An `actionId` already committed or
still awaiting its ruling returns 409 `duplicate-action` before any model call.
A player reads these three codes in plain words that point back to look's actions (for
`referee-off`, "Free-form words are switched off in this world. Named actions still work;
try one of the actions look lists."; for `referee-budget`, "This world has spent what it allows
for free-form words for now."); the inspecting owner's why and journal, receipts and call records keep the real reason.
| Characters | `unknown-character`, `not-present`, `declined`, `board-changed` |
| Expeditions | `confirm` |
| Structures | `would-fall`: the act would bring parts down on the visitor or someone beside them. The journal keeps `{kind: "warned", action}`; the same act as their next goes ahead ([structures](../../packages/simulator/docs/structures.md#the-warning)) |
| Holdings | `needs-piece`, `not-held` |

## Client calls

The client exports `playPrivateGameTurn({origin, gameId, token, note, decide, answer})`.
Return an action from `decide(call)` and reply text from `answer(gameAnswer, call)`.
Await each `call({feature, privacyClass, request, requestedModel, execute})` in order.
It captures the prompt or JSON-serializes a decision before passing that text to
`execute`, which returns the model value and usage. The helper completes the call
and returns `{answer, text}`.

On any player request, optionally send `Clockgrove-Call` with base64url-encoded UTF-8 JSON
such as `{"tool":"walk","app":"text","version":"1","words":"Go north"}`. Preserve the
player's spelling and whitespace. Never send credentials in a note. Even without a note,
the server records the operation and returns its per-game `Clockgrove-Call-Sequence`.
Sequences start at one and include reads and refusals. The trace id matches `traceresponse`.

The helper sends a fresh lowercase UUID v4 as `?actionId=` on each `POST /act`.
The game stores it with the action in the same transaction. Reuse by the same visitor in the same game
returns 409 `duplicate-action`; each visitor's action IDs, stored answers and calls are their
own, and only the visitor who made a call completes it. The guest MCP reads a stored `actionId`'s first answer, and
keeps shared-play action keys for the guest token's 365 days, through internal routes no public
router forwards. A stored answer read so restarts the owner's inactivity interval. Keys are
stored with a SHA-256 digest of the action, never its text, and a shared command holding a
sensitive-looking detail keeps no bytes; a call that takes such a key over answers `pending` code
`action-unknown`.
Only one call with a shared key runs at a time: the first lookup claims the key, and a repeat that
finds it claimed waits up to 30 seconds (the perceptions wait limit) for the first answer, else
answers `pending` code `action-running`. A guest request may work under a claim for five
minutes, the `shared_retry` window of a pending command (`GUEST_ACTION_REQUEST_MS`). The store
enforces that limit: past it, the holder is refused its bytes step and its check just before it
observes, so it neither submits nor reads perceptions again. The claim lasts one minute longer
(`GUEST_ACTION_CLAIM_MS`), so a holder whose claim has run out is a request that has already
ended. A claim also ends when its answer is kept, or when the call ends without one; the next call
then takes it over and resubmits any command bytes the lost holder kept. A holder that stops
between its last check and the next step can still read perceptions early or send the one line
the player asked to send; that is accepted for speech in a shared space.
If the response is lost, the player can submit
`POST /calls/{actionId}/complete` once in place of the sequence form. The server
resolves the original sequence within that game before writing the receipt, returning
404 if no action committed. The helper propagates the transport failure after
completion. It never replays the action or interprets a lost response as a failed decision.

For words the client could not interpret, send the note with `POST /calls` and `{}`.
This returns `{sequence}` and records `not-understood` without changing the turn or journal.
After answering, send `POST /calls/{sequence}/complete` with a body like this one.

```json
{
  "answerBytes": 28,
  "elapsedMs": 21,
  "modelCalls": [{
    "feature": "parse", "requestedModel": "a", "servedModel": "b",
    "inputTokens": 12, "outputTokens": 2, "costUsd": null,
    "latencyMs": 15, "firstTextMs": 10,
    "input": { "privacyClass": "conversation", "text": "Which exit did the visitor name?" }
  }]
}
```

Measure elapsed time from receiving the call through answering. Timing alone is valid without `modelCalls`.
Use null for unknown cost or unavailable time to first text. Every model receipt must
include classified `input`. Missing input returns HTTP 400 `{"error":"invalid-completion"}`.
Capture the exact prompt or serialized decision request in `input.text` at invocation.
Set `input.privacyClass` to `private_cognition` for private actor material and
`conversation` otherwise. Only the player supplies these records. The engine cannot
verify their content or classification. Never send answers.
Completion returns `{sequence}` once. A repeat returns 409 and an unknown call returns 404.
Completion and inspection create no player calls.

The linked world owner with `runtime:world-inspect` can request
`GET /calls?after=0&limit=50` with the owner's bearer credential. Player access returns 403.
Each successful read is audited. The response contains `calls` ordered by increasing
`sequence` strictly after the cursor. Pass the last returned sequence as the next cursor.
The example shows the defaults. The maximum limit is 100.

Each record carries the note fields, `sequence`, `wordLength` in UTF-16 code units,
`traceId`, and the completion fields. Without conversation access, present words become
`redacted` and retain their original length. Missing scalars are null and missing lists
are empty. The `outcome` is `started`, `ok`, `won`, `not-understood` or a refusal or error
code. A refusal names its `rule`. An action that wins by matching a direct event has
`rule` set to `win`. The first new journal entry gives `journalPosition`,
an action's decimal position gives its string `commandId`, and `points` lists awarded ids.
Neither inspection nor call completion refreshes the game. Call records and their read
audit expire with it.

## Opening a model request

The calls list omits model inputs. Each model record carries a `callId`
such as `2.1` for the first model call in player call 2. Both positions start at one.
Use the linked owner's bearer header with [run inspection](runs.md#inspector-api).

```http
POST /v1/runtime/runs/inspect
Content-Type: application/json
Authorization: Bearer <owner credential>

{"version":1,"tenantId":"local","worldId":"lighthouse","timelineId":"main","spaceId":"beacon.gallery","runId":"private:cba66b11-fab5-4200-95da-8a586205c2c6:2.1"}
```

Set `runId` to `private:<gameId>:<callId>`. The response echoes `{runId}` in `entry`
and contains one run with `prompt`
(`artifactId` equal to the call ID, `privacyClass` and `text`), `wordLength` from the
player note and `withheldReason`. The last field is null when text is visible.
The owner needs `runtime:world-inspect` and `operator_evidence` in every space.
Without `conversation`, the server sets text to null and gives `conversation` as
the reason. Private actor material also requires `private_cognition` in every space,
with that category as the reason if missing. Other callers receive 403
`authorization_refused`. Missing or expired requests return 404 `run_not_found`.
Each lookup records the viewer digest, game ID, `prompt:<callId>` and decision
(`allow`, `withheld` or `deny`) in `read_audit`. Inputs expire with the game.

## Storage and limits

Malformed bodies return 400. Completions allow 1 MiB for multiple escaped model
requests and metrics. Other bodies allow 8 KiB. Excess returns 413. The simulator allows 256
active turns. Local and hosted storage allow 1,024 games per world. Starting or copying a game at
capacity returns 409 `world-full`. The server serializes competing updates and assigns
each call its sequence number in the same transaction as the game update.

The server keeps the complete journal from turn 0 until the game expires or the operator retires
the world's private games. A single turn can award many points, so the server imposes
no event count limit that could prevent undo, start over or restart. Refusal history
expires with the game. Read audits accumulate until the operator removes the private
directory. Disk usage and replay time grow with the number of actions, awards and controls.

The store also keeps each game's world as it stands in `game_rows`: one row per thing, one per
held thing and one per thing the elements act on. An act writes only the rows it changed, in the
transaction that saves the journal; a deletion removes the thing's rows the same way. The server keeps the last 8 games played in memory: a look at one
whose journal has not changed is answered from there, and an act moves only what it changed. Any
other game resumes from its journal, not from these rows. The rows are written whole when a game starts and never
rebuilt afterwards.

Locally, each world has a directory under `$XDG_STATE_HOME/clockgrove/private-games`
(default `~/.local/state/clockgrove/private-games`). The directory name hashes the
resolved pack path, content hash and seed option. Restart with the same
pack and seed to resume. The shared world's temporary database is independent.

Keep the world's private `games.sqlite` directory secure. It contains the guest signing key
and private conversation records alongside the journals used to resume play after the server stops. To retire all games and their
credentials together, stop the server and remove that world's private directory.

## Model costs

The linked owner may read `GET /v1/private-games/{gameId}/costs` with
`runtime:world-inspect` and `operator_evidence` in every space. The response has
the same `total`, `byActor` and `byFeature` as the [world cost read](model-costs.md).
A player credential alone receives 403. The game does not run models itself.
Each client `modelCalls` entry counts once under its submitted feature and null
actor. USD rounds to the nearest microdollar per call, half up. Null cost still
contributes calls and tokens, and makes its totals lower bounds.

On a local world with private games, the linked owner's
`POST /v1/runtime/model-costs/query` also includes those entries across all retained
games, using the server's completion time for windows and UTC dates. The runtime
and private ledgers are read in sequence, so a concurrent completion may be newer
than the runtime snapshot. Inspection is audited in `read_audit` under `costs` and
does not extend a game's lifetime.

## Hosted

A deployed world's Worker serves `/v1/private-games` with the same player routes and
answers as the local world. It handles these routes before the runtime's authentication.
Play needs no PostgreSQL. The Worker binds the world's
[personal-details](personal-details.md#private-games) door for its private games from its own
environment, as for the shared world: the judge, gateway key, `PERSONAL_DETAILS` and signing secret.
A guest is no world member, so the judge's call is usage-admitted and settled in the world's
PostgreSQL as the world's system principal (`system:world:<worldId>`), with no persona.

A hosted game's [characters](#characters) answer `talk` through the world's model gateway
(`MODEL_GATEWAY` and its key), with the local world's alias and bounds. Each call is
usage-admitted first, with source `private_character`, as the world's system principal in the
definition's first space: the world's mode, its world and player `model_call` budgets, then that
space's [admission hook](usage.md#admission-hook). The call's calls and tokens are then
settled into the world's tallies, and it is recorded as feature `private-character` in the
world's model-call accounting. Without the gateway's key, models are off and the character
answers the pack's `unavailable` line (`off`); a refused admission answers it as `budget`, and an
admission that cannot be asked or a failed call as `failed`. Play goes on either way. A refused
admission, or one that never answered, releases its hold with no usage; a settlement that fails
is retried under the same call and, if it still fails, logged as
`private-character-settle-failed`. When the personal-details judge cannot judge a talk's topic
(its own call refused by a spent budget, failed or late), the character still answers: the turn
is journaled without the topic, with the pack's line as `budget` or `failed`, and no model is
asked.

A hosted game's referee rules free-text actions through the same gateway with the alias
`private.referee`. Each call is usage-admitted first with source `private_referee`, as the
world's system principal in the definition's first space, against the world's mode, its
owner-set world and player `model_call` budgets and the space's admission hook, then settled
into the world's tallies and recorded as feature `private-referee`. Without the gateway's key,
models are off and the action is refused `referee-off`; a refused admission refuses it
`referee-budget`, and an admission that cannot be asked or a failed call `referee-unavailable`.
The player reads each in plain words, no turn is spent, and named actions keep working. A
settlement that fails is retried under the same call and, if it still fails, logged as
`private-referee-settle-failed`.

Games live in a `PrivateGameDO` Durable Object with SQLite storage. It has the same tables
as the local store: `issuer`, `games`, `game_members`, `game_invitations`, `guest_passes`,
`ended_tokens`, `game_activity`,
`game_calls`, `game_call_viewers`, `game_call_audit` and `read_audit`.
There is one per world and published definition, named by the sha256 of the definition's
bytes. Games persist across Worker restarts and redeploys of the same pack. A deploy whose
pack changes the definition starts a fresh store, which refuses earlier guest tokens.
The local limits apply: 1,024 games, and 14 days of guest or 365 days of other inactivity.
Each store also keeps a Durable Object alarm at its next game's expiry, or its next
[desk work](#bring-a-photo-or-recording) if sooner, which deletes
expired games, their journals and calls on time. A store no request reaches any more, such
as a superseded definition's, still retires its games so.

A start without a credential returns a guest token as described in
[Start and resume](#start-and-resume). The token is HS256 with issuer
`<RUNTIME_ORIGIN>/private-games` and audience `RUNTIME_ORIGIN`. Locally the issuer is
`urn:clockgrove:private-games` and the audience `clockgrove-local`. Each store makes a
random signing key and keeps it in the Durable Object's storage. A token from one deployed
world is refused by another. The runtime's own trusted issuers accept a guest token only in a
world whose visitor policy sets `sharedGuests: true`, and then only as verified by the store
that signed it ([guest shared play](mcp.md#guest-shared-play)); elsewhere they never do.
The guest issuer's name is reserved: the environment schema refuses a trusted issuer named
`<RUNTIME_ORIGIN>/private-games`, and the Worker trusts none of that name but its own.
A caller with a token from one of the world's `TRUSTED_ISSUERS` plays as that visitor.

`/v1/private-games/guest` is the shared-space guest identity. `POST` with no credential returns
201 `{token, scope}`, `scope` the `{tenantId, worldId, timelineId, spaceId}` of the world's shared
space; `GET` with `Authorization: Bearer <guest token>` returns `{issuer, subject, audience,
issuedAt, expiresAt, scope}` (times in ms), or 401 `invalid-token`. A world without
`sharedGuests: true` answers both with 403 `{error: "guests-not-shared", reason: "This world does
not let guests join its shared space."}`.

Owner-only routes are not served hosted. These answer 501 `{"error":"owner-route-not-hosted"}`:

- the list, `GET /v1/private-games`;
- `GET /v1/private-games/{gameId}/costs` and `GET /v1/private-games/{gameId}/calls`;
- `POST /v1/private-games/{gameId}/copy`.

The runtime's own routes have no private-game share hosted: `POST /v1/runtime/runs/inspect`
answers a `private:` run ID as the runtime answers any run it does not hold, and
`POST /v1/runtime/model-costs/query` counts the engine's calls only.

A world without the `PRIVATE_GAME_DO` binding or whose Worker names no definition answers
every private-games route 404 `{"error":"private-games-not-served"}`.

At deploy, a pack that declares a visitor policy publishes its game definition to the
world's assets bucket. The definition holds the genesis birth state, the parsed visitor
policy and the validated spaces as canonical JSON. Its key is `private-games/<sha256>.json`,
and the deploy sets the Worker version's `PRIVATE_GAME_DEFINITION` variable to that sha256.
A pack without a visitor policy publishes nothing and leaves the variable unset. A published
object never changes and is never deleted, so the game activates with its Worker version: a
failed Worker publication leaves the live version serving what it served, and a rollback
restores the earlier version's game. The Worker checks the bytes against the digest and
names the Durable Object by it. [Deploy files](#deploy-files) gives the binding, migration and deploy phases a world
repository needs.

Each world's rate limit counts requests per source IP. A program that relays many
players from one IP, such as a storyteller's, shares one budget. Raise the world's
`budgets.requestsPerMinute` for it.

### Deploy files

Each `deploy/wrangler/<environment>.json` that serves them adds this binding under `durable_objects.bindings`:

```json
{ "name": "PRIVATE_GAME_DO", "class_name": "PrivateGameDO" }
```

Append a migration after the existing tags, with the next tag number:

```json
{ "tag": "v3", "new_sqlite_classes": ["PrivateGameDO"] }
```

The fixture world's files in `worlds/fixture/deploy/wrangler/` show both, and its pack declares the visitor policy `beacon.visitors`, so staging serves its guest game. The binding is optional. Without it the world deploys as before and answers every private-games route 404 `private-games-not-served`. The configuration check refuses a binding whose migration is missing or not last.

- **Publication.** When the pack declares a visitor policy, the deploy writes the game definition to the assets bucket (`resources.buckets.assets` of the [world's environment](../runbooks/infrastructure.md), bound as `ASSETS_BUCKET`) at `private-games/<sha256>.json`, before the Worker publication, and names it in the Worker's `PRIVATE_GAME_DEFINITION`. This is the "Wrangler private game publication" phase. When the pack declares none, the deploy publishes nothing and the Worker version names no definition. A changed definition starts a fresh game store.
- **Cloud check.** With a visitor policy and the binding, the world's cloud check starts a guest game without a credential and plays one action. Otherwise it expects `private-games-not-served`. The account-free report gives `privateGames.binding`.
- **Rate limit.** The world's rate limit counts requests per source IP. A program that relays many players from one IP, such as a storyteller's, shares one budget. Raise the environment's `budgets.requestsPerMinute` for it.
