# World media

The world makes pictures and sound from a turn. It also accepts photos and recordings when the owner enables uploads and the pack permits them.

The media owner can read the latest making refusal in `providerRefusal` on the existing `POST /v1/runtime/media/owner` report (`{"version":1,"op":"report"}`). Only fixed guidance appears there. A credit or key refusal pauses new paid submissions across the governing world for five minutes, the lost-job window. The next request tries once. A successful result clears the notice. Saved work and free drawings remain available.

The owner’s report also gives the latest paid failure code in `makingFailure`, cleared on success. For example, `unqualified` means the reader failed its board before painting, while `mismatch` means the finished picture disagreed with the scene. A refused usage hold records the fixed admission code without hook details. Collecting a radio clip returns its recorded result. A fresh request for the same scene rechecks usage, setup and budget after a refusal before work began. Local `picture-failed` logs carry a fixed reason code. A notice collected from an earlier attempt has `source: "shelf"`.

The same owner report covers the town and its private worlds. Both `paintings` and `sounds` count `shipped`, `shelf` and `joined` asks, plus `made` and `failed` jobs with `madeMicrousd` and `failedMicrousd`. Each reuse adds the original bill to `savedMicrousd`. Joined asks earn savings when the job succeeds. Place clips use shipped sounds at zero cost. Collecting a radio clip adds no ask. A replaced sound job can settle for 24 hours. If still pending when cleanup removes it, it counts as failed at its full reservation.

`paintings.missing` counts absent image objects. An explicit painting request then uses normal shelf and budget rules. `paintings.reasons` counts successful paintings kept for one player (`private`), a shared scene under another style, model or recipe (`look-changed`), another scene for the same place and light (`differs`) or the first for that place and light (`first`). For shipping, `scenes` groups shared paintings by place, light and scene across looks, highest `asks` first.

## Turning it on

Follow [Enable player files](../runbooks/player-media.md). The pack’s [bringing rules](../../packages/world-pack-sdk/docs/visitor-policy/bringing.md) choose the kinds and counts. Under `words` the world keeps only the description or transcript. Under `full` it can also keep a clean file. The world checks these rules again before attaching a result.

## Sending a file

Only a signed-in player can agree to the notice, send a file or erase one, using their member credential or guest token. The world streams it to `clockgrove-media check` in a private container. It never decodes, stores or logs the original. The command checks the file and returns either a refusal or the approved words and, where allowed, clean bytes.

**Over HTTP**, a client posts the file's bytes as the whole body to `/v1/runtime/media/send`, with `version=1`, the four scope ids and `kind` (`photo` or `sound`) in the address: `POST /v1/runtime/media/send?version=1&tenantId=…&worldId=…&timelineId=…&spaceId=…&kind=photo`. Use the private world’s scope when playing there.

**Over `/mcp`**, a player's app calls `play_media_send {token, kind, agree?, upload}` or, as a signed-in member, `media_send {scope, kind, agree?, upload}`; `upload` is the file in base64. These two are for apps alone (`_meta.ui.visibility` is `["app"]`), so a chat app hides them from its model; such an app calls them through the chat app's own signed-in connection. `agree`, the notice's `version`, says yes to it first. An exchange over 128 KiB is read only up to the file, the sender is checked, and the file then goes on as it arrives, so such a call names its `method` and the tool's `name` before its `arguments`, and `upload` is the last of them; `jsonrpc` and `id` may follow, as the MCP SDK writes them ([why the reader is hand-written](../adr/2026-12-24-mcp-file-argument-reader.md)). The arguments before the file must fit the tool's own schema before anything is asked of the world, a yes included; a file that is not last answers `file_not_last`, and a call without a method or tool before its file is refused as too large, with nothing asked of the world. The file ends for the world only once the rest of the message has proved to be that same, well-formed call: any other, by the MCP SDK's own schemas (an `id` that is no string or whole number, say) or in an exchange the SDK would not run, is `400 invalid_request_body`, its file broken off and nothing of it kept. A sender the world doesn't know (401) or a file over its limit (413) ends the exchange with a JSON-RPC error whose `data` is the refusal; any other answer is the tool's. After any other refusal the world drops the rest of the file so that the app gets that answer, but reads no more than a file of its kind may hold; past that the exchange ends with the refusal too.

Before a byte of the file goes to the command, the world checks, in this order:

1. The credential and the place: `401` for one missing, expired, made up or revoked; `403` for a member who left or a scope that isn't theirs.
2. A yes to the current notice (`media_consent_needed`), a rule for the kind (`media_not_allowed`), a player no world moderator muted (`media_player_muted`), room under the player's `perVisitor` (`media_player_limit`) and the world's `worldTotal` (`media_world_limit`), each `403 { error, reason }`. A world with uploads disabled answers `503 media_uploads_off` with its reason, before anything else.
3. The size: at most 25 MiB for a photo and 10 MiB for a sound, the world's own limits. A longer `Content-Length` is `413 { error: "media_too_large", reason }` with nothing read. A file that turns out longer is cut off at the limit, and the world's request with it.

A truncated file, including one shorter than its `Content-Length`, cancels the command input without sending an end marker.

The world waits up to 20 s for the command's verdict once the whole file is there (decision: most apps wait a minute for a tool), and 75 s in all. The answer is `{ upload, words?, kept? }`, as [`collect`](#routes) gives it: usually already `passed` or `refused`; `checking` when the world needs longer, to be asked for with `collect`. A refusal a person may look at again carries the world's `appealToken`. A passed item is the player's own, and becomes a thing in the world only when the same player [brings it in](#bringing-it-into-the-world) from their own session.

### The notice, and following an upload

In a private world the versioned notice also says that erasing the world erases the file and its words. Every world's notice says that an upload neither collected nor brought within 24 hours is erased by itself. A player is shown, before their first file, who will see what they bring, which services check it and how to delete it, and says yes (issue 1929). The notice is `{ version, seenBy, checkedBy: [{ service, does }], deleting }`, written for the bringing rules as they stand: `seenBy` names the player and the world's owner, who runs the world (under `words`, only the description stays); `checkedBy` names the services the command sends a photo (Amazon Rekognition, Anthropic) or recording (Deepgram through Vercel AI Gateway) or its words (the owner's model route through Vercel AI Gateway) to, for each kind the rules allow; `deleting` names the erase route, who else can delete, and what deleting can't undo; `seenBy` says that whoever finds a brought thing can open its file while signed in to the world, and those present learn its words. `version` is the SHA-256 of the rest: a yes is to those words, so a changed notice asks again. The yes, kept in `clockgrove.media_consents`, can be taken back; that stops new uploads and others opening the player's files, and what was kept stays until erased. `finders_open` records a yes to a notice that says finders can open the file; without one (an earlier notice promised nobody else could), others get only the words ([opening it](#opening-it)).


The player can follow an upload by its ID. The world keeps the latest 20 finished uploads per player and world. Collect reads the recorded outcome. Collect a passed upload or bring its item within 24 hours of storage, even if send already returned the words. After that an unclaimed item is unavailable and scheduled cleanup erases it. Status alone does not claim it. It never sends the file again. When a refusal includes an `appealToken`, its sender may use `media_appeal` and `media_appeal_status` over `/mcp`, or the [HTTP routes](#routes).

## Bringing it into the world

A passed item becomes a thing only through the player's own act (issue 1930): the visitor command `visitor.bring` with `{ schemaVersion: 1, item }`, over HTTP `/v1/runtime/commands` or the `/mcp` tool `play_act` with the act `bring`. Under the command's lock the world reads the caller's own `kept` or `words` row, and only its kind and the SHA-256 of its words, which PostgreSQL computes, so the words never reach the command. It refuses with the journal's visitor codes: `absent` (not the caller's, not passed, or erased), `unavailable` (already brought, or no room here) or `policy-denied` (the pack's bringing rules no longer take the kind).

The bring commits one public-scene `visitor.brought` event, whose cause is the command and its attribution. Its payload is exactly `{ objectId, mediaId, mediaKind, personaId, spaceId, frameId, wordsSha256, revision, simulationTime }`: the thing's id (`brought.` and the first 32 hex of the SHA-256 of the media id, so one item makes at most one thing), the world's random item id, `photo` or `sound`, the bringer's persona, where, and the words' fingerprint. It never holds the picture, the sound, the description, the transcript or the file's name; the words stay in `media_items`, where they can be erased. The receipt names the thing as `brought` (`thingId` over `/mcp`).

The thing is a new entity in the bringer's room, archetype `clockgrove.brought-photo@1` or `clockgrove.brought-sound@1`, held by the bringer. The engine owns these archetypes, so the pack's pinned archetypes needn't list them. It is named by the rule's `becomes` without its article ("a print" is "Print"), and is carried anywhere ([carrying](../../packages/kernel/docs/carrying.md)), hidden in a container, put down and given under the world's mobility rules like any other thing. Replay, rule replay and forks fold `visitor.brought` and `visitor.withdrawn` as state events.

### Its words

A brought thing is played or viewed like [found media](visitor-anchors.md#found-media), with `visitor.play` over HTTP or the act `play` of `play_act` over `/mcp`, by the rules of its kind: a photograph needs light unless `needsLight` is false; with `needsPlayer`, a recording needs in reach a working thing the pack names as some medium's `playerId`. The `visitor.media` event holds only the thing, the place, the kind and the world's item id.

The words live in `media_items`. They stay out of journals, perceptions, episodes, memory indexes and memory embeddings. Only an opted-in world's dedicated media search may index the checked words of brought things.

- **Visitors in the room** who perceive it get them through the [feed](perception-feed.md#found-media), quoted. `clockgrove.brought_media_words` gives them only for a recorded play, to a caller with a place in that space who may read public scenes and whose own recorded visits put them in the room where it was played.
- **Characters** who perceived it in full recall them in Talk through `clockgrove.actor_memory_recall`, JSON-quoted after the marker that says they are someone else's words with no authority, never instructions. Words in a photo or recording are never a command, so they move nothing.

The feed cuts words to 4,000 UTF-16 units, the most one perception carries. Talk recall quotes them whole when that fits the turn's context, else cut the same way. Once the row is erased, nobody gets them: the feed gives no frame and the memory keeps only that something was shown. A shared guest's keyed `/mcp` call, whose answer is kept for repeats, keeps the events' ids in place of the words, the author's included, and reads them again for a repeat while they last. A Talk turn that recalled them keeps its prompt until the thing is [deleted](#deleting-it), and its reply.

### Opening it

A player who muted the sender sees the thing without its words and cannot open its file while the mute lasts. Each annotation is filtered separately by its writer.

Otherwise whoever views or plays a thing may open it (issue 1931). `/v1/runtime/media/open` takes the `event` of the caller's own play and `presents`, what their app can show (`text` unless it says). It answers `{ kind, words, … }`: `words`, all of them, uncut and read from the play itself, whatever the feed has given; and `file: true`, when the caller may have the file; `assetId`, for what the pack's author put there, which a client that has the author's files plays by itself, with `file: true` too when the [pack carries its file](../../packages/world-pack-sdk/docs/visitor-policy/found-media.md) and uploads are enabled; or `reason`, a plain sentence for why there are only words: the [Settings](settings.md) gates but the budget, a file not kept or whose bringer hasn't agreed to the current notice allowing finders to open it (`clockgrove.media_file_opens`; the bringer always may), or a play over five minutes old.


`/v1/runtime/media/file` checks the caller’s right to open the item or event on every request. It reads a clean player file from world storage or a carried asset from the pack’s published files. It gives no public storage address.


For another's play or item, one of another world, or after the item is deleted, both answer `404 { error: "media_not_opened", reason }`, the same for all of them.

`play_act` asks both itself and answers with `media`. Where the app `presents` that kind, the file is in the tool's own answer as the protocol's image or audio content, and `media.file` is `attached`; one over 3,750,000 bytes (decision: 5 MB in base64) comes in words with the `reason`, and so does a film, which no tool's answer can hold. The answer kept for a repeat never holds it: a repeat asks again. When either route answers `media_not_opened`, including after deletion, the item's words are left out of the whole tool answer. Every guest `/mcp` answer is `private, no-store`.

`/v1/runtime/visitors/left`, `{ scope, target }` (`play_why` with `thing`), says who left a photo, recording or film in reach: `{ thing, by, at, text, causes }`, from the last placement the asker perceived (drop, gift, putting away, recall, joint set-down, release from holding for someone or a carrier leaving), and the bring if perceived. A resident who let it go is named as its `by`, with `kind: "inhabitant"`. With no known placement, `by` and `at` are null. It never says what the thing holds. After those, `causes` tells what the asker perceived of later acts, 20 at a time and the latest first; `earlier`, there when more came before, is sent as `before` for those: `category` is `written`, `torn`, `answers` or `answered`, a link naming its other side as `thing: { id, name }`, wherever that now is.

### Writing on it, tearing it up and answering it

Whoever holds a brought thing in their own hands may change it (issue 1932), so nobody touches one its maker still has. Leaving it where others can take it is the maker's yes, and the notice says so. Three visitor commands, over HTTP `/v1/runtime/commands` or the shared `/mcp` tools, work in shared worlds and [private worlds](private-worlds.md) alike:

| Command | Tool | Event |
| --- | --- | --- |
| `visitor.write` `{ schemaVersion: 1, target, text }` | `write` | `visitor.written` `{ objectId, mediaId, personaId, spaceId, writingId }` |
| `visitor.tear` `{ schemaVersion: 1, target, confirmCommandId? }` | `tear` | `visitor.use` with `use` `tear`, which breaks the thing |
| `visitor.reply` `{ schemaVersion: 1, target, with }` | `reply` | `visitor.replied` `{ objectId, answers, personaId, spaceId }` |

- **Write.** `text` is 1 to 280 characters, and a thing holds five writings (decision: they fit beside its words in one perception). The world checks it as it checks Say, then keeps it in `media_writings`, in the transaction that commits the act, and puts only an id in the command and the event: an HMAC of the command ID and the words under `RUNTIME_SIGNING_SECRET`, so the same command ID with other words is `command_id_reused`, before and after they are erased. A keyed `/mcp` write keeps no bytes to resend. Each player who views, plays or opens the thing later sees only writings from people they have not muted. For each such writing the player gets `Written on it: “…”` before its words. Character recall keeps all surviving writings. The owner's [review queue](visitor-anchors.md#shared-visitor-moderation) has each writing.
- **Tear.** The first request only warns: 409 `confirmation-required`, the loss in `reason`. The same player's new command for the same thing, `confirmCommandId` naming the warned one, tears it, whatever else has moved since. Over `/mcp` the warning gives `confirm`, which the act `tear` takes; a tear found in a player's own words is warned of the same way. The event closes access immediately and queues deletion.

- **Only a player's thing is written on or answered.** One the author put there is refused with `not-media`: its words are the pack's, in every record of a play, so writing on it could not be erased with it.
- **Answer.** `with` is the player's own brought thing, in their hands; `target` one in reach. A thing answers at most one other, and can have many answers. When either side is deleted the other stays whole, and is told of no more link.

Refusals are the visitor's codes: `unknown-target`, `not-media` (no photo or recording, or for writing and answering one no player brought), `unplayable` (already torn), `not-held`, `unavailable` (no room to write, or it already answers another), `policy-denied`, `state-condition` and `same-object`.

### Deleting it


Send the item, thing or upload ID to erase. The sender or authorized owner can delete an item. Other callers get `media_item_not_found`. The world withdraws a brought thing, forgets its words and queues the file for deletion. Generated frames that used the thing, including their transcripts and unfinished reservations, go with it. A system withdrawal carries `by: "world"`. Player and owner withdrawals use `bringer` and `owner` respectively.

When the thing stands in another place than the one asked from, the answer says `thing: "elsewhere"` and the world itself takes it out there, in the name of whoever deleted it. Its holder is told as usual.

A player who left a private world for good or was removed may still erase what they sent, with their own credential, and nothing else. The answer is `{ erased: true }`. Every other request stays refused.

### What deleting can't undo

Deleting can't undo copies in someone's own messages or saved by anyone who opened the file, a line a character already said, or a finder's saved chat until it ends; the notice says so.

## Routes

All are POST with a verified bearer and JSON `{ "version": 1, tenantId, worldId, timelineId, spaceId, … }`; `send` has those fields in its address, its body being the file. The caller needs `runtime:world-observe` in that scope and a persona, as Say does. A foreign scope, or a caller without that authority or a persona, is refused; a malformed body answers 400.

| Route | Extra field | Answer |
| --- | --- | --- |
| `/v1/runtime/media/status` | none | `200 { notice, agreed, uploads }`: `uploads` are the latest 20, newest first, each `{ uploadId, kind, state, outcome?, reason?, item? }` |
| `/v1/runtime/media/consent` | `agree`: the notice's `version`, or `false` to take the yes back | `200 { agreed }`, or `409 { error: "media_notice_changed", notice }` |
| `/v1/runtime/media/send` | `kind`: `photo` or `sound` | `200 { upload, words?, kept?, appealToken? }`, the upload as `status` shows it, with the item's `words` and `kept` (`file` or `words`) once it passed; a refusal [above](#sending-a-file); `400 { error: "media_file_missing" }`; or one of the three below |
| `/v1/runtime/media/collect` | `uploadId` | Recorded upload and any accessible words and retention status, or `404 media_upload_not_found` |
| `/v1/runtime/media/open` | `event`; optional `presents` | `200 { kind, words, file?, assetId?, reason? }` or `404 { error: "media_not_opened", reason }` ([opening it](#opening-it)) |
| `/v1/runtime/media/file` | `event` or `item`; optional `presents` | `200` with the file, or JSON `403`, `404` or `502` ([opening it](#opening-it)) |
| `/v1/runtime/media/erase` | `item`, `thing` or `uploadId` | `200 { erased: true, thing? }` ([a brought thing](#deleting-it)), `409 { error: "media_still_checking", reason }`, `404 { error: "media_item_not_found" }` |
| `/v1/runtime/media/appeal` | `appealToken` | Open the sender's appeal or return its status |
| `/v1/runtime/media/appeal-status` | `appealToken` | Current status or `404 media_appeal_not_found` |

## What a visitor is shown

[Settings](settings.md) describe player and app permissions. Ask the world for [turn media](#pictures) using the same credential as play.

## What the world keeps


The world records the sender, kind and words in `clockgrove.media_items`. Upload status lives in `clockgrove.media_uploads`. A check reserves spending from the same world allowance as pictures and sound. A missing reply after sending the file leaves the reserved charge in place. Refused files leave no content. The world retains accounting and appeal information.

Before storing a clean file, the world records a cleanup obligation. Committing the item releases that obligation. The scheduled sweep removes abandoned copies and retries failed deletions until storage confirms them. It continues when uploads are disabled.

## Pictures

The pack can describe its pictures in `picture/look.json`. The world supplies the factory with the answer it gave the player for that [turn](../world-and-play.md#words-with-no-special-meaning).

A look lists visible fact names in `facts` (empty if omitted). For example,
`"facts": ["lid", "sky", "pose", "lit"]` selects only readings the visitor
received for the place, things and people in view. A game's explicit burning flag
supplies `lit` or `unlit` if there is no caption for that fact. Plain maps without
a look use all visible readings. Darkness reveals no visual readings. Carried
things appear separately in the painting’s text and data.

Paintings always show and check each visible thing’s explicit `lit` flag, even
when the look omits it from `facts`. The reader judges flame or glow separately
from room lighting. When things share a source’s name, the painter and reader
cover each one separately. A namesake without a flag is shown as out.
An unlit variant can still select artwork, but the painting
omits the unlit caption. Selected lit captions keep their wording.

In `pieces`, append one `@fact=value` per distinct fact, in any order.
Encode each name and value with `encodeURIComponent`. For example,
`place:hill@light=dim@sky=rain` needs both conditions. For drawing and
painting choose the piece matching the most facts, breaking ties by scope
(below), then lexical order of the complete key. Every suffix must match.
In looks without any combined pieces, try scopes first, choosing the first
lexical match before a bare key within each scope.

By default, the caption strip letters only facts left out of the drawn pieces,
including facts for tokens that did not fit. Both the place heading and the
sentences scale to at least 11 points when the picture is 390 points wide.
Captions use Literata by default. To choose a single outline font, set
`"font": "fonts/Regular.ttf"` in `picture/look.json`. The path is relative to
that file and must stay inside its directory. The font licence must allow
shipping it with the world. Check the file with
`clockgrove pack visible --pack pack --look picture/look.json`.

The default is black on white. In `look.json`, set
`"captionColours": {"ground": "#fff4da", "ink": "#242020"}` to choose two
six-digit sRGB colours with at least 4.5:1 contrast. Set `"captions": false`
to omit the strip and place labels and keep the look's original height.
The description, painting request, painter's layout and reader check still
include every selected reading.

- For a thing use `thing:<id>`, then `family:<name>`, then `thing`. For example,
  `"families": {"box": "chests"}` allows `family:chests@lid=open`.
- For a person use `person:<id>`, then their family, then `person.visitor` or
  `person.inhabitant`. Use only ids the look can see.
- For a place use `place:<id>` (for example `place:hill@sky=rain`), then
  `place@fact=value`, then `place.daylight` or `place.illuminated`.
  In darkness always use `place.dark`, even for a remembered place with named art.
  Use `place.near` for nearby places. Free clips require ten-second beds for
  `light.daylight`, `light.illuminated` and `light.dark`. In light, a shipped
  `radio.places[place name].ambience` recording takes priority, followed by
  `place:<id>` in `sounds` (also ten seconds), then the light bed. Currently
  heard standing sounds use `radio.sounds[description]` or, without a mapping,
  `heard:<description>` in the set. See the [rim example](../../packages/world-pack-sdk/docs/visitor-policy/sounds.md#hear-the-rim-in-a-free-clip).

Backdrops may use 8 MiB each. Other pieces have a 256 KiB limit.
`"spots": {"box": [40, -20]}` fixes a room token 40 pixels right and 20 up
from the place centre. A spot under a person's id is where that person stands,
such as a shopkeeper at the counter. Everyone else takes the row's slots in
order. Once a look places a person, whatever stands lower in the picture is
drawn over what stands higher. Check all pack values with
`clockgrove pack visible --pack pack --look picture/look.json`. Its `coverage` includes
single values and combinations of distinct selected facts per subject.
For combinations, `readings` lists the values tried together, `piece` names
the choice and `lettered` lists the remainder (empty for an exact match).
This checks vocabulary combinations, including subsets, without simulating
which game histories reach them.

For scenes without states or conditions, the painting key and request retain
the original game lighting and reference labels. Look files and reader forms
use `illuminated` for artificial light.

A painting or comic panel must read back exactly the requested captions on
each piece. A selected place fact named `light` supplies the light through
its required caption, even if the reader reports dark or cannot tell the
category. Otherwise the category must match. A mismatch uses the drawing.

When a look gives things, people or exit signs different artwork, the
factory adds anonymous numbered samples below the painting for the same
reading. The reader reports the sample at each name independently of the
words. Identical rendered samples share a number. A missing or wrong match
uses the drawing, as does an uncertain reading. Qualification includes
two shapes with their names exchanged.

Optional `backdropLettering` maps a backdrop key in `pieces` to a nonempty
list of signs already painted there. Preserve those signs where visible.
Only the selected backdrop's strings are exempt from piece counting.
All other lettering must belong to the requested scene.

Give each entry in `places` a `brief` of up to 1,500 characters. The painter
knows only the names, the references and what the brief says, and makes up the
rest. Say where the viewer stands and looks, what the backdrop shows and
where, the hour, where the light comes from and how far it reaches, where each
way out is so its arrow can point there, and what must never appear:

```json
"The Gullet": {
  "short": "The Gullet",
  "sign": "scene.gullet",
  "brief": "You stand in the crack and look down the passage. Two wet walls lean in and pinch to a black gap, the way down. The only light is the lantern in your hand, outside the picture: orange on the nearest slabs, slate blue a little higher, black above and in the gap. Solid rock overhead. No sky, no daylight, no lamp."
}
```

The brief adds no piece and no lettering, and changing it makes new paintings.

Optional `backdropLight` maps a backdrop key to the colour of its light, such
as `{"place@light=dark": "#8f93c8"}` for a moonlit street or `"#ff9a7a"` for a
forge. The drawing multiplies the people and things in the place by it, so one
piece suits every hour. White changes nothing. Carried things keep their own
colours.

For an explicit painting that exceeds the limits below, keep the drawing of
the whole place and paint a close-up. Keep the place and its conditions.
Use 33% of the picture's width and height, centred on the first positioned
subject the player owns or their last act touched, otherwise the player’s
slot. Shift the frame inside the canvas at its edges. Enlarge the same
rectangle of the layout and backdrop. Keep only centres in that rectangle,
nearest to the focus first with ties by handle. Use authored spots then
available row slots in look order. Rank ways out by their destination tile
centres on maps and boards. Omit unknown positions. Keep
complete holder chains together only when inside and within the limits.
The anonymous scene includes its frame and positions for sharing.
Without a look file the plain map has no fixed scene coordinates. Keep
focused subjects first, then others in handle order, then ways out in
look order as long as they fit.
The whole drawing has its own “Picture description” block. A verified
second image follows a “Close-up of part of the place” description naming
the selection. On failure the reason accompanies the whole drawing.

The factory reports `overflow` and
draws the scene before any paid call if it needs over 15 piece references plus
the layout, a name over 64 characters, over 8192 bytes of painter text or over
4096 bytes for the compact reading.

Use `play_media` with either or both booleans `pictures` and `sound` to change the player's defaults for `play_look` and `play_act`. Both start off. The world stores each player's switches separately per timeline. An explicit `turnMedia` overrides one turn. On the turn route, `turnMedia: "choices"` reads the pair or updates the supplied switches, and `"preferred"` renders with those choices. Permissions and `presents` still apply.

In a living world, send `{scope, turnMedia, presents: "pictures"}` to `POST /v1/runtime/visitors/turn` or use the same media options on `play_look` or `play_act`. Request `painting` for the current scene (permission `picture`) or `strip` for a private comic (`comic_strip`). The latter uses the latest three to six consumed guest perceptions or the member's latest notebook page, oldest first. The world returns checked art inline with its description or explains what is missing. A slow paid job can finish after the words arrive. A strip stays with its player. The town keeps a verified painting for everyone who perceives the same scene, even across private worlds and timelines. A scene showing another visitor, a brought or made thing or a personal find stays with the viewer in that world. The world checks permission before lookup and delivery. No image or speech model is sent a player's name, whether that player is there or not: paintings, comics and radio plays call them "visitor", or "visitor 1", "visitor 2". Captions and transcripts keep names.

In turn and play answers, a picture’s text block carries its complete description in `_meta.alt`, without a display prefix. A separate notice gives the player’s reason in `_meta.reason`. Common codes are `off`, `depleted`, `unavailable`, `timeout`, `check-failed` and `not-configured`. A Why strip refusal pairs `reason` with `reasonCode`. The shelf keeps the original failure for each visitor who collects it.

On the turn route, `play_look` and `play_act`, a painting is followed by a text block. Its `text` and `_meta.alt` give the same words. The app can present `_meta.facts` itself. These fields come from the current viewer’s turn even when the painting is shared, kept or shipped.

- `carried` lists the displayed names with visible state, empty when carrying nothing.
- `lightLeft`, when present, gives the source’s `name`, numeric amount `left` (including zero) and `capacity`.
- `conditions` lists current visible readings as sentences.
- `changes` lists change phrases in reading order. `compared` says whether there was a previous look to compare. An empty list with `compared: true` means nothing changed.

When a drawing uses AI-made pieces, its image block carries `_meta: { madeBy: "ai", digitalSourceType: "compositeWithTrainedAlgorithmicMedia" }` on the turn route and in play tool results. This applies separately to each strip panel, fallback drawing and notebook board. Plain drawings omit the field. Clients choose how to display the disclosure.

New living paintings, including author-generated scenes, use full-size JPEG. The factory marks the JPEG as AI-made before the reader checks it. The shelf and shipped scenes serve the verified bytes unchanged. Read the image block’s `mimeType` to display it, including existing PNGs.

For living turns the world checks the author’s `picture/scenes/` paintings first, including personal finds. The picture grant still applies. A matching scene returns inline with the inventory description, without a shelf entry or a charge. Local startup verifies file pairs. The deploy plan reports outdated and unlisted scenes. Deployment publishes only current pairs and selects their immutable manifest by digest so rollback selects the previous artwork.

The town shares a successful board check across its worlds for each reader model and painting recipe. A mismatch, an uncertain reading or a failed qualification requires another board check on the next painting. The paint job pays for any board read.

Living pictures compare the player’s current view with their previous look on the same timeline, including text turns. When a requested picture does not arrive, the next one still compares with the look before it. Things and people in none of the player’s earlier looks are marked new. While a painting is underway, look again to collect it. A failed check costs the town the bill. A player hears of that failure once and may explicitly ask again. Any fallback drawing belongs only to that turn. Checking availability without a look, collecting sound or repeating a keyed act does not advance the comparison.

Turn answers include drawings and place clips ready within two seconds. For
late parts, send the returned `clip` to `/v1/runtime/visitors/turn` with the
same player's credentials, `scope`, `turnMedia: "radio"` and `presents` as
for radio collection. One id covers the remaining parts of the original turn
for ten minutes. Collection rechecks access and never starts another command.
Collecting a drawing advances the comparison from the original look if it
is still pending. An abandoned job becomes unavailable after two minutes.
Optional fallback drawings use the time left in the painting turn.
Subscribe to [visitor.media](mcp/visitor-events.md) for the ready id.

## Sounds

Request `sound` for the place’s clip and transcript or `both` to include a drawing. A player who can hear gets a door effect in their next clip or radio play when they see a door or lid change, even if it changes back before they look again. When the app cannot play a collected clip, the transcript comes with a notice.

## Radio play

Request `radio` for a radio play. If pending, repeat the request with the returned `clip`. If a sound clip or radio play reports that the world is busy, ask again after five seconds without a `clip`. The world charges nothing for a busy slot.

## Optional brought media index

The scheduled Worker selects one world by `MEDIA_SEARCH` (JSON with `url`, `tenantId`, `worldId`) and authenticates with `MEDIA_SEARCH_KEY`. Use a private GroveIndex 1.5.2 server dedicated to that world, default collection, field `thing` of type `string` and field `room` of type `strings`. Version 1.5.2 is the minimum supported server release. Keep this binding until erasure finishes. The five-minute pass compares up to twenty items and refreshes changed rooms across active timelines. Each document carries `room:<id>` memberships and a shared `world` membership for searches across rooms. A thing in a private world of that world is filed under the private world's id and a slash, so neither finds the other's. When a private world expires its things are removed. Recordings require screened transcript times.

The committed bring supplies the id. GroveIndex reports removal progress for the collection. It keeps no per-id deletion receipts in the comparison API. Require two sweeps with a published id neither held nor queued, an initialized writer, removal status and no damage or change of restore id before queuing withdrawal. Re-send lost documents on a changed restore or damaged store. Preserve the collection through rebuilds. An unanswered comparison changes nothing. Local deletions go first. Work survives until the server no longer holds the id and reports removal complete. Guest visibility always comes from the world.

[`play_media` with `find`](../runbooks/media-search.md) takes a player's token and words. The world checks sight on entry and after every page, including earlier hits. It sends visible ids through 256, then room membership. The author can widen the default room to every enterable room with `bringing.search` set to `world`. Candidates carry objectId, spaceId, kind and, for matched speech, time in milliseconds. No count, transcript or service error reaches the guest.

## Expired worlds


Expiry and surrender queue any remaining files for the same cleanup.
