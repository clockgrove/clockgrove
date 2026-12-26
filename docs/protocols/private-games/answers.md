# Answers

A game answer contains `gameId`, `guestId`, `turn`, `score`,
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

The current answer's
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
`observation`, spending no [turn](../../world-and-play.md#words-with-no-special-meaning); an id it does not show answers 422 `unknown-id`. It offers only the one of `light` and `extinguish` that would change
something. It lists `listen` and `touch` whenever the world accepts them or refuses them with
the pack's own reason (`state-condition`). The player sees public handles for perceived entities,
and can follow a score's `cause` with `/why?event=N` to see the action that earned it.
In a copy, the guest's reads, including `/why`, reflect only what the player perceived
during replay and subsequent play. Even for the owner, `/recap` and `/hint` use only
the player's view. The GET suggests an exit without consulting a solution.

In a game with [know-how](../../../packages/simulator/docs/private-game.md#know-how-and-tiredness),
an answer carries `knowHow`: `{id, name, cause}` for each thing the player knows, the cause
`taught` (optional `by`, the teacher), `read` (optional `thing`) or `worked-out` (optional `by`,
the deed; a sound by its kind only). In a game with tiredness, it carries `tiredness`:
`{level, limit}`.

In a game with [holdings](../../../packages/simulator/docs/private-game.md#holdings), it carries
`holding`: `{pieces: [{id, name, description?}], others?: [{id, name, count}]}`, the player's own
pieces and, where the pack lets others count them, how many each visitor beside them holds. An act
the pack needs a piece for is refused `needs-piece`.

In a game with [fastenings](../../../packages/simulator/docs/private-game.md#fastenings), a lit
answer also carries `fastenings`: `{target, kind, condition, words}` for each one in view.

[word-budget]: # (975)

A successful `move`, `pickup`, `put`, `light` or `extinguish` can give the actor
`performed: {kind, target}` on that answer alone. The target is the exit or the
thing’s handle at the time of the act. A refusal or failed test gives no cue.
Remote standing sounds and their changes carry `distanceM` from the listener’s
hearing for mixing. No source identifier or path accompanies it.
