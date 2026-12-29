# Private game media

`PrivateGameClient.readSettings(gameId, token, { presents, forms })` calls
`POST /v1/private-games/{gameId}/media/settings` with `version: 1` and those optional
[settings](../settings.md). Current players get `media` and any `forms`. Guests use `guestMedia` regardless of `sharedGuests`. The world checks game membership and media grants again before delivery.

[word-budget]: # (58)

## Turn pictures and sound in MCP

The [world’s media settings](../settings.md#turn-media) apply to private games. Ask the app to turn pictures or sound on or off. It calls `turn_media` with the game's
`gameId` and `token` and either or both booleans `pictures` and `sound`. Each player starts
with both off. The game remembers them until the player leaves or the game expires.

On `look` and `act`, pass `presents` each time (default text). Override the switches
once with `turnMedia` set to `pictures`, `sound`, `both`, `painting`, `strip` or `radio`.
Ask for `available` to list choices. Collect pending radio with `clip` on `look`.
POST the same choices to `/v1/private-games/{gameId}/media/turn` with the player's
bearer token for the current look. The world supplies the answer and returns words
with inline files or a notice for missing media.
A checked painting arrives as its description starting `Made by AI.`, its image, then a description and PNG of what you carry, remaining light and known changes. The words remain if drawing the band fails.

[word-budget]: # (125)

## Bring a photo or recording

Where the pack's [bringing rules](../../../packages/world-pack-sdk/docs/visitor-policy/bringing.md)
allow it and the world has a [media desk](../media-desk.md), hosted or in `pnpm dev:world`, a player
brings their own photo or recording into their game. The desk's routes are the shared world's
([Routes](../media-desk.md#routes)) at `POST /v1/private-games/{gameId}/media/{route}`, `route` being
`status`, `consent`, `send`, `collect`, `open`, `file` or `erase`, with the same fields without the
four scope ids. A player in the game [sends a file](../media-desk.md#sending-a-file) with their own token.
Over `/mcp` they are `game_media`, `game_media_send` (the app's alone), `game_media_bring` and
`game_media_delete`. A world without a desk answers 503 `media_uploads_off`. Caves and expeditions take nothing in.

For a refused recording, send its `appealToken` with `version: 1` to `appeal` and read the
decision with `appeal-status`. The corresponding tools are `game_media_appeal` and
`game_media_appeal_status`. Only the sender in that game can use the token.

The desk knows a player as `game:<game id>:<player id>`, so an item and its receipt belong to one
game. The rules' `perVisitor` and `worldTotal` count within that game.

`act` with `{"kind": "bring", "item"}`, `item` being the caller's own item that passed, puts the
new thing in their hands, at the cost of a [turn](../../world-and-play.md#words-with-no-special-meaning). It is then carried, hidden, put down and given
like any other. Another's item, or an unknown or deleted one, is refused `absent`; one already in
the game `unavailable`. `{"kind": "play", "objectId"}` shows or plays
it to everyone there, as it does the photographs, recordings and films the pack's author put in the
game. The answer has `media: {objectId, medium, mediaId?, words?, assetId?}` and the others' feed
`{kind: "media", person, text, medium, mediaId?, words?, assetId?}`: `mediaId` for a brought one,
`assetId` for the author's, only to a player granted that media kind. Refusals: `not-media`,
`too-dark`, `unplayable`, `no-player`. A character there may later quote the words when it
[talks](../../../packages/simulator/docs/private-game.md#brought-photos-and-recordings).

**Open it.** `POST …/media/open` with `thing`, `presents?` and `pass?` answers as the shared world's
[`open`](../media-desk.md#opening-it), all the words included, while the caller's own last act is the
play of that thing, else 404 `media_not_opened`. A brought thing's `mediaId` as `thing`
gets the words of any play of the caller's own. It gives `file` only for that last act, with the `pass` the
play's `media` gave, which lasts five minutes. Another's file opens only while its bringer's yes is
to the notice as it stands; the author's, whose pack carries it, needs no yes. `POST …/media/file` gives the file itself to the same request, or to one
with the caller's own `item` in place of `thing` and `pass`, each time decided anew.
`act` over `/mcp` asks both and adds the answer to `media`, with the picture or sound in its own answer;
a repeated `key` gets all the words still, or none once the item is deleted.

**Who left it.** `GET /why?left=ID`, or `why` with `thing` over `/mcp`, `ID` being the thing's id in
the caller's look: `{thing, by, turn, text, causes}` from the journal's acts still in play, `by` null
where the author put it. A thing out of reach is refused `unknown-target`, any other thing `not-media`.

The game's store keeps the words apart from the journal and adds them, cut to 4,000 characters, as
an answer leaves. The journal, kept answers and call records hold only the ids, who brought it,
where, and the words' SHA-256.

**Delete it.** `POST …/media/erase` with `item` or `thing`, for whoever brought it, also after they
left the game, or the world's owner: in a deployed world the caller whose verified token's mapped
`role` claim is `owner`, in `pnpm dev:world` its owner. Anyone else gets 404 `media_item_not_found`
and nothing is erased. The desk erases the file first; if it doesn't confirm, the answer is 502
`media_unavailable` and all stays as it was. Then one transaction:

- erases the words;
- takes the thing out of every turn, so no undo brings it back, takes no turn itself, and works in
  a finished game;
- journals `{kind: "withdrawn", objectId, by}`, `by` being `bringer`, `owner` or `desk`, and tells the
  bringer and whoever held it;
- erases the inputs of the model calls that may quote the words, reported before or later for a call
  already made: its bringer's since the item came, and everyone's since it was first shown. Their
  costs stay. Deleting it again erases no more.

What a character already said stays in the journal, but no later prompt draws on it. The answer is
`{"erased": true, "thing": "withdrawn"}`, without `thing` for an item never brought in.

**When the desk deletes it**, by its message or as an hourly comparison finds, the same transaction
runs with `by` `desk` ([how the world learns](../media-desk.md#when-the-desk-deletes-it)).

**When the game expires**, its words go with it in the same transaction, and each file the desk
still keeps is queued. The desk is asked until it confirms, after a minute, then twice as long each
time up to a day. An upload the player never collected
is erased too: 23 hours after it was sent, or whenever the desk is next reached, it tells the world
which item the upload gave. The Durable Object's alarm does this hosted; the running process, once a minute, in
`pnpm dev:world`.

An item has one owner, so the world owner's copy of a game something was brought into answers 409
`media-brought`.

[word-budget]: # (850)
