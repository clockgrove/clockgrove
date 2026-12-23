# Media desk: the world's side

A world may turn on the optional [media desk](../../apps/media-desk/docs/media-desk.md), a service its owner runs beside it that checks, cleans and keeps a photo or recording a member sends. The world signs what it asks of the desk, accepts only what the desk passed, and keeps an item's id, kind and words. It never holds, fetches or serves the file.

## Turning it on

Two Worker settings, published by the deploy from the environment's optional `mediaDesk` block ([infrastructure](../runbooks/infrastructure.md)):

- `MEDIA_DESK`: unset or empty, the desk is off; else `{ "url", "publicKey" }`. Off, the deploy names nothing for the desk, except that a Wrangler file with `keep_vars: true`, under which Cloudflare keeps any variable a deploy leaves out, gets `MEDIA_DESK` written empty: that is the only way such a deploy switches an earlier desk off. `url` is the desk's https address (http only on `localhost` or `127.0.0.1`), with no credentials, query or fragment. `publicKey` is the desk's Ed25519 public JWK (`kty`, `crv`, `x` only).
- `MEDIA_DESK_SIGNING_JWK`, a secret: the world's Ed25519 private JWK (`kty`, `crv`, `x`, `d` only). Its public half is the desk's `MEDIA_DESK_WORLD_PUBLIC_JWK`.

A world without them, or with either unreadable, answers every media route `503 { "error": "media_desk_off" }` before reading the request, and holds nothing for the desk.

The world signs as its runtime origin (`RUNTIME_ORIGIN`, set by every deploy; `clockgrove-local` in a local world without one) followed by `#world-` and the hex SHA-256 of its tenant id, a NUL and its world id. That is the `iss` of every ticket and request and the `aud` it requires of a receipt, so a receipt for one world is never accepted by another, even one with the same origin, key and members.

The world's [bringing rules](../../packages/world-pack-sdk/docs/visitors.md#bringing-photographs-and-recordings), as the deployment's cap lowers them, decide what a member may send and what stays. A kind gets a ticket only under level `words` or `full` with a rule for it (`photograph` for `photo`, `recording` for `sound`). The ticket's `keep` says what the desk may keep, from the rules when it is signed: `file` under `full`, `words` under `words`. Under `words` the desk never keeps the file: it erases every copy it made and confirms that before it answers, and its receipt says `keep: "words"`. The world records such a receipt straight as `words`, with no erase call, and gives no link for it. The rules as they are when a receipt arrives still decide what stays. A `file` receipt under `full` keeps the file. Under rules lowered to `words` since the ticket, the world has the desk erase the file, and confirm it, before it records the words; with no rule for the kind any more, it has the desk erase the file and keeps nothing, and words it already kept are forgotten. Nothing is recorded for an item until that erase is confirmed, so no item whose file the rules no longer let the world keep can be linked.

## Routes

All are POST with JSON `{ "version": 1, tenantId, worldId, timelineId, spaceId, … }` and a verified bearer. The caller needs `runtime:world-observe` in that scope and a persona, as Say does. A foreign scope, or a caller without that authority or a persona, is refused; a malformed body answers 400.

| Route | Extra field | Answer |
| --- | --- | --- |
| `/v1/runtime/media/ticket` | `kind`: `photo` or `sound` | `200 { ticket, mode, deskUrl, expiresInS: 600 }`: the member posts the file to `deskUrl` (the desk's `/intake`) with the ticket; or `403 { error: "media_not_allowed" }` |
| `/v1/runtime/media/receipt` | `receipt`: the desk's answer's `receipt` | `200 { item, kind, words, kept }`, `kept` being `file` or `words`; `403 { error: "media_not_allowed" }` (the file erased, nothing kept); `410 { error: "media_item_erased" }`; `422 { error: "media_receipt_refused" }`; or `502 { error: "media_desk_unreachable" }` (the file's erase not confirmed; nothing new is recorded, so the member can try again) |
| `/v1/runtime/media/link` | `item` | `200 { request, deskUrl, expiresInS: 300 }`: the member posts the request to `deskUrl` (the desk's `/links`) and gets a short-lived link; or `404 { error: "media_item_not_found" }` |
| `/v1/runtime/media/erase` | `item`, or `receipt` | `200 { erased: true }`, `404 { error: "media_item_not_found" }`, `422 { error: "media_receipt_refused" }` or `502 { error: "media_desk_unreachable" }` |

The ticket's `mode` is `open` when the world's space is open to strangers (the visitor policy's `sharedGuests`, the reading the [personal-details](personal-details.md) check uses), else `invited`; the desk applies its policy by mode. The ticket, link request and erase request carry exactly the claims the desk's contract names, are signed with EdDSA and live 600, 300 and 300 seconds; each has a fresh `jti`, which the desk accepts once.

A receipt is accepted only when the desk's key signed it with `typ` `media-receipt+jwt`, `iss` `clockgrove-media-desk`, `aud` this world and `sub` the calling principal, unexpired, with exactly the claims `iss`, `aud`, `sub`, `item`, `kind`, `keep`, `words`, `iat` and `exp`. `item` must be a lowercase UUID, `kind` `photo` or `sound`, `keep` `file` or `words`, and `words` 1 to 65,536 characters (decision: 10 MiB of AAC at 24 kbps is under an hour, and an hour of speech is under 10,000 words). Accepting the same receipt again keeps one item and answers the same. A receipt for an item the world has erased answers 410, however often it comes back.

The world sends the erase request to the desk's `/erase` itself, waiting at most 30 s, and forgets the item only once the desk answers `200 { "erased": true }`. Any other answer leaves the item kept and answers 502, so the member can try again; the world never forgets an item the desk may still keep.

An erase names an item the world keeps, or brings the desk's receipt for it instead. A receipt is checked as for the receipt route, except that it may be past its `exp`: it still proves the item the sender's. So a sender who never registered an item, and came back after its receipt expired, can still have the desk erase it.

## What the world keeps

`clockgrove.media_desk_items` holds, per item, the tenant, world, item id, the sender's principal, the kind, its state, the words and when the state was recorded. The state is `kept` (the desk keeps the file), `words` (the desk erased the file; the words stay) or `erased`. An `erased` row is a marker with no words: its key refuses the item's receipt from then on, atomically with the receipt's insert. A marker goes after 8 days, a day past the longest any receipt for the item can live, when the sender next erases something. Its row-level policy shows, adds and removes a row only under the sender's own runtime context; the runtime role cannot change a row, so a change of state is a delete and an insert in one transaction.

## Pictures

A world's author can describe how its pictures look in `picture/look.json` in the world's own repository; the owner points the desk at that directory with `MEDIA_DESK_LOOK_DIR`. The world, the engine and the world pack never read it. A player's client sends the desk the answers the game already gave it and gets back a picture of what that player perceives, drawn from those answers alone, with alt text ([pictures](../../apps/media-desk/docs/media-desk.md#pictures)). The client shows the words first; with media off or the desk down, the words come without a picture.

