# Media desk: the world's side

A world may turn on the optional [media desk](../../apps/media-desk/docs/media-desk.md), a service its owner runs beside it that checks, cleans and keeps a photo or recording a member sends. The world signs what it asks of the desk, accepts only what the desk passed, and keeps an item's id, kind and words. It never holds, fetches or serves the file.

## Turning it on

Two Worker settings, published by the deploy from the environment's optional `mediaDesk` block ([infrastructure](../runbooks/infrastructure.md)):

- `MEDIA_DESK`: empty, the desk is off; else `{ "url", "publicKey" }`. `url` is the desk's https address (http only on `localhost` or `127.0.0.1`), with no credentials, query or fragment. `publicKey` is the desk's Ed25519 public JWK (`kty`, `crv`, `x` only).
- `MEDIA_DESK_SIGNING_JWK`, a secret: the world's Ed25519 private JWK (`kty`, `crv`, `x`, `d` only). Its public half is the desk's `MEDIA_DESK_WORLD_PUBLIC_JWK`.

A world without them, or with either unreadable, answers every media route `503 { "error": "media_desk_off" }` before reading the request, and holds nothing for the desk.

The world signs as its runtime origin (`RUNTIME_ORIGIN`, set by every deploy; `clockgrove-local` in a local world without one): that is the `iss` of every ticket and request and the `aud` it requires of a receipt.

## Routes

All are POST with JSON `{ "version": 1, tenantId, worldId, timelineId, spaceId, … }` and a verified bearer. The caller needs `runtime:world-observe` in that scope and a persona, as Say does. A foreign scope, or a caller without that authority or a persona, is refused; a malformed body answers 400.

| Route | Extra field | Answer |
| --- | --- | --- |
| `/v1/runtime/media/ticket` | `kind`: `photo` or `sound` | `200 { ticket, mode, deskUrl, expiresInS: 600 }`: the member posts the file to `deskUrl` (the desk's `/intake`) with the ticket |
| `/v1/runtime/media/receipt` | `receipt`: the desk's answer's `receipt` | `200 { item, kind, words }`, or `422 { error: "media_receipt_refused" }` |
| `/v1/runtime/media/link` | `item` | `200 { request, deskUrl, expiresInS: 300 }`: the member posts the request to `deskUrl` (the desk's `/links`) and gets a short-lived link; or `404 { error: "media_item_not_found" }` |
| `/v1/runtime/media/erase` | `item` | `200 { erased: true }`, `404 { error: "media_item_not_found" }` or `502 { error: "media_desk_unreachable" }` |

The ticket's `mode` is `open` when the world's space is open to strangers (the visitor policy's `sharedGuests`, the reading the [personal-details](personal-details.md) check uses), else `invited`; the desk applies its policy by mode. The ticket, link request and erase request carry exactly the claims the desk's contract names, are signed with EdDSA and live 600, 300 and 300 seconds; each has a fresh `jti`, which the desk accepts once.

A receipt is accepted only when the desk's key signed it with `typ` `media-receipt+jwt`, `iss` `clockgrove-media-desk`, `aud` this world and `sub` the calling principal, unexpired, with exactly the claims `iss`, `aud`, `sub`, `item`, `kind`, `words`, `iat` and `exp`. `item` must be a lowercase UUID, `kind` `photo` or `sound`, and `words` 1 to 65,536 characters (decision: 10 MiB of AAC at 24 kbps is under an hour, and an hour of speech is under 10,000 words). Accepting the same receipt again keeps one item and answers the same.

The world sends the erase request to the desk's `/erase` itself, waiting at most 30 s, and forgets the item only once the desk answers `200 { "erased": true }`. Any other answer leaves the item kept and answers 502, so the member can try again; the world never forgets an item the desk may still keep.

## What the world keeps

`clockgrove.media_desk_items` holds, per item, the tenant, world, item id, the sender's principal, the kind, the words and when it was accepted. Its row-level policy shows, adds and removes a row only under the sender's own runtime context; the runtime role cannot change a row. Only the receipt route writes it and only the erase route removes it.
