# Media desk

The media desk is an optional Node service that a world owner runs beside the world. It takes a photo or a voice recording only from the world, on a one-use request the world signed for one player's file. The desk holds the file in memory, checks it, makes a fresh copy, writes words for it and hands the copy to a `Keeper`. A file that fails a check, whose check cannot run, or that runs out of time is deleted, and the sender gets a fixed sentence that names only the category. The world passes the file on and never holds it.

The desk is a Node service, not a Worker: sharp is a native module, and the HEIC decoder needs WebAssembly and more memory than a Worker gives.

## What ships when

- **Part 1:** the desk library (`src/desk.ts`), the HTTP server (`src/server.ts`), tokens, cleaning, the words checks, the production adapters and an in-memory ledger. There is no `main.ts`, so part 1 cannot be deployed on its own.
- **Part 2:** keeping through GroveStore 1.2.0 (`src/keep.ts`): the keeper, the durable ledger and the shared used-token store, plus `src/main.ts`, which composes and starts the desk. See [Keeping through GroveStore](#keeping-through-grovestore).
- **Part 3:** the world side ([protocol](../../../docs/protocols/media-desk.md)). The world signs its requests, accepts only a receipt the desk signed and deploys nothing for the desk unless it turns it on. Its infrastructure makes the desk's bucket, with a one-day expiry rule on `hold/`, and its deploy runs the desk beside the world ([running a world's desk](../../../docs/runbooks/media-desk-deploy.md)).

`memoryLedger()` stays for tests; a deployed desk keeps counts, spend and appeals with `groveLedger`.

## Tokens

All tokens are JWTs signed with EdDSA (Ed25519) and checked with `jose` 6.3.1 (`src/tickets.ts`). The world holds its private key; the desk holds the world's public JWK and its own private JWK (with `x` and `d`). `TicketBook.deskPublicKey` is the desk's JWK without `d`, for the world to check receipts.

| Token | Signed by | `typ` | `aud` | Claims, exactly | Lifetime |
| --- | --- | --- | --- | --- | --- |
| Intake request | world | `media-intake+jwt` | `clockgrove-media-desk` | `iss` (world), `aud`, `sub` (sender), `kind` (`photo` or `sound`), `mode` (`invited` or `open`), `keep` (`file` or `words`), `filters` (below), `iat`, `exp`, `jti` | at most 300 s |
| File request | world | `media-file+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub` (the player it is for), `item`, `iat`, `exp`, `jti` | at most 300 s |
| Asset request | world | `media-asset+jwt` | `clockgrove-media-desk` | as a file request, `item` being an asset id of the world's author | at most 300 s |
| Erase request | world | `media-erase+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub`, `item`, `iat`, `exp`, `jti` | at most 300 s |
| Answer request | world | `media-answer+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub` (sender), `upload` (an intake request's `jti`), `iat`, `exp`, `jti` | at most 300 s |
| Compare request | world | `media-compare+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub`, `iat`, `exp`, `jti` | at most 300 s |
| Media pass | world | `media-pass+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub`, `media` (allowed kinds, space-separated), `iat`, `exp`, `jti` | at most 600 s |
| Budget request | world | `media-budget+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub`, `iat`, `exp`, `jti` | at most 300 s |
| Receipt | desk | `media-receipt+jwt` | the world (`iss` of the intake request) | `iss` (`clockgrove-media-desk`), `aud`, `sub` (sender), `item`, `kind`, `keep`, `words`, `iat`, `exp` | 7 days |
| Gone message | desk | `media-gone+jwt` | the world (`iss` of the intake request) | `iss` (`clockgrove-media-desk`), `aud`, `sub` (sender), `item`, `iat`, `exp`, `jti` | 300 s |
| Appeal token | desk | `media-appeal+jwt` | `clockgrove-media-desk` | `iss` (`clockgrove-media-desk`), `aud`, `sub` (sender), `world`, `refusal`, `category`, `mode`, `iat`, `exp`, `jti` | 30 days |

Rules for the tokens the world signs:

- An intake request's `filters` is `{ "violence": boolean, "hate": boolean, "words": [string, …] | null }`, exactly those keys: the world author's [filters](#the-authors-filters), with `words` the author's bad-language list (each word 1 to 256 characters) or `null` when that filter is off.
- The claim set must match exactly; an extra or missing claim refuses the token. A file or erase request must carry `sub`; the world has decided that this player may, and the desk does not judge it again.
- `exp - iat` must not exceed the lifetime, `iat` must not be in the future, and the clock tolerance is 0.
- Each `jti` is accepted once, except a media pass's, used for every picture while it lives, and a budget request's, which makes and keeps nothing. Used `jti`s go through the `UsedTokens` port (`claim(jti, exp, at)`, atomic), shared by every request. `memoryUsedTokens()` keeps them in one process and drops each once its `exp` passes; `groveUsedTokens(store)` keeps them in GroveStore, shared across restarts and desk instances (below).
- A token is at most 4,096 characters and each string claim at most 256 (decision in `src/tickets.ts`: no claim the world signs needs more).
- An intake request is spent when the desk reads it, even if the file is then refused.

The 7-day receipt lifetime is a decision: the world takes the receipt when the desk answers or the sender next asks, and a week covers a dropped connection. The 30-day appeal lifetime is a decision: time for a person to read the appeal. The appeal `refusal` claim is a random UUID; appeal tokens are not single-use.

## Order of checks

Every upload goes through `Desk.admit` and then `Desk.check`. `admit`, before any byte of the file is read:

1. Request: verify the world's intake request. Failure: `ticket`.
2. Busy: at most 8 admissions waiting for their file or being checked at once. Failure: `busy`.
3. Photos off: a photo when a connected matcher is unavailable, or when no matcher is installed and the owner has not opted in. Failure: `photos-off`.
4. Budget: spent plus reserved has reached the budget. Failure: `budget`.
5. Admission: one slot is taken, and the 60 s deadline starts. `admit` returns an opaque `Admission` (`kind`, `signal`) that only this desk can use, once.

`check(admission, body)`:

6. Admission: one this desk gave, not yet used, released or expired. Failure: `ticket`, or `timeout` once its deadline passed.
7. Size: 25 MiB for a photo, 10 MiB for a sound. The server stops reading at the cap. Failure: `too-large`.
8. Hold: the bytes are placed in an in-memory map under a random id and `held` is counted.
9. Type: magic bytes only. A photo must be HEIC, JPEG, PNG or WebP; a sound must be M4A. Failure: `unsupported-type`.

The server reads the body only after `admit`, so the slot bounds the bytes buffered too. A sender who disconnects gives the slot back through `Desk.release`; a body still arriving at the deadline is answered `timeout`. Every path out of `check`, a refusal before any check included, overwrites the sent bytes with zeros; `intake` calls `admit` inside the same `try … finally`, so an `admit` that throws can't skip it.

A photo then goes through:

10. When connected, the known-image matcher runs on the original bytes, before any other adapter or the cleaner sees them.
11. Fresh copy (see Cleaning). Undecodable input: `unsupported-type`.
12. Classify the fresh JPEG. In this order: `sexual-content`, `bank-card`, `id-document`.
13. Readable text found by the classifier goes through the words checks. A hit or an unjudged answer: `personal-text`.
14. A child in `open` mode: `child`.
15. In `open` mode, every face and plate must have a place in the picture: four finite numbers (a missing coordinate is never read as zero), a width and height above zero, and some part inside the picture. Otherwise: `check-failed`, because it can't be blurred. A box partly outside is cut to the picture and blurred.
16. Describe the photo and check the words. Sexual content in the words: `sexual-content`; any other hit: `words`.
17. The author's filters that the request turns on, and only those: violence (`violence`), a hate symbol (`hate`), the author's words in the readable text (`bad-language`), hate in the readable text (`hate`). See [The author's filters](#the-authors-filters).
18. Under the request's `keep: "file"`: keep the copy in the store's holding place, sign a receipt, save the pass and finish the item. Under `keep: "words"`: write nothing to the store, sign a receipt that says `keep: "words"`, save the pass, and confirm by reading the store that nothing is left under the item's id before answering; an erase not confirmed in time is the usual failure, and the sweep finishes the job.

A sound skips the match, classification and blur: fresh copy, transcribe, check the words (no clear words: `no-words`; sexual content: `sexual-content`; personal details: `words`), the author's filters on the transcript (its words: `bad-language`; violence: `violence`; hate: `hate`), keep, receipt.

When the item ends, passed or refused, the held bytes are overwritten with zeros and dropped. Any other error is `check-failed`, and an error after the deadline is `timeout`. Every adapter call gets the deadline as an `AbortSignal`, and the desk stops waiting at the deadline even if a call never returns.

The item's id is worked out from its request before the write: a version 8 UUID from the SHA-256 of the intake request's `iss`, `sub` and random `jti`. A request is used once, so it gives at most one item, no other world's request names it, and nobody without the `jti` can guess it. The desk passes it to `Keeper.keep(id, kind, bytes)`, so it can always erase by that id, and can tell the world the id from the upload's `jti` for as long as the file is kept. The write lands in the store's holding place, apart from kept items, where nothing can be read or sent. Only `Keeper.finish(id)`, called after the receipt is signed and the pass is saved, makes it a kept item. `finish` is a conditional commit: in one step of the store it makes a kept item only if the held item is still there, so once an erase has confirmed the id absent, a finish still in flight can never make a kept item, however late it lands. Keeping is undone whenever the sender is not told it passed: on a deadline, an error, a receipt that can't be signed, a pass the ledger can't save or a finish that doesn't answer within the deadline, the desk erases that id, and again once the write or finish settles if it ever does. Erasing runs in the background, so the sender's answer never waits for it: each try is bounded by the deadline, and a failed or silent try is retried, the wait doubling from 250 ms to 30 s, until the store confirms the id is gone. `Desk.settled()` resolves once every such erasure is confirmed. A pass is counted only when its save succeeds; a pass rolled back is uncounted and refused (`timeout` or `check-failed`), and the corrected counts stay marked until a save holds them, however long the ledger's store is out.

The promise rests on the sweep, not on any write answering. `Desk.sweep()` lists the holding place (`Keeper.list()`) and erases every item that no check is working on, that no erasure already under way is erasing, and that is older than the deadline. It erases with `Keeper.eraseHeld(id)`, which in one step of the store erases the id only while it is still held, so a listing that went stale while an item finished never erases a kept item. It runs when the desk starts and on a timer (`sweepEveryMs`, the deadline by default), so a write that commits late, whether or not it ever answered, is found by the next sweep. `Desk.close()` stops the timer and hands the ledger over (below). Part 2's store also puts an expiry rule on the holding place, so its files go even if the desk never runs again.

One loop owns saving the ledger. A change marks the ledger changed and the loop saves again, with the ledger as it is then, while it is marked; its one error handler is attached when it starts. A request that need not know its save finished (a refusal, a settled cost) adds nothing but the mark, so a save that never answers gathers no queue, handler or promise. A request that must know (a pass, an appeal) waits for a save that holds its change, up to its own deadline; a pass whose save fails or doesn't come in time is refused. After a failed save the loop tries again, at once when something changed meanwhile, else after a wait doubling from 250 ms to 30 s that a new change ends. `Desk.close()` ends the loop's retries, waits for the save under way and for every paid call to settle its cost, then saves once more what is unsaved; once it resolves, the closed desk never writes the ledger again, so a desk started after it owns the ledger and its spending is never overwritten. A save or paid call that never answers keeps `close()` pending, and the ledger is not handed over until it resolves. The GroveStore ledger also fences writers by epoch (below).

## The match path

When the matcher answers `match`, the desk drops the hold at once, counts `matched` (not `refused`), calls the matcher's `report({ world, at })` with no content and answers `not-accepted` with no appeal token. Nothing is cleaned, classified, described or kept. The desk waits for `report` at most until the deadline and then answers anyway; a failure of `report` changes nothing for the sender. A match that answers after the deadline is still counted and reported, though the sender has already been told `timeout`.

## Refusals

A refusal body is `{ "error": "media-refused", "category", "reason", "appealToken"? }`. The categories, statuses and sentences are fixed in `src/refusals.ts`.

| Category | HTTP | Reason | Appeal token |
| --- | --- | --- | --- |
| `ticket` | 401 | This file came without a valid request from the world, so nothing was kept. | no |
| `too-large` | 413 | This file is too large to send, so nothing was kept. | no |
| `unsupported-type` | 415 | This kind of file can't be sent here. Send a photo or a voice recording instead. | yes |
| `photos-off` | 503 | Photos can't be accepted right now, so nothing was kept. | no |
| `not-accepted` | 422 | This photo can't be accepted, so it was deleted and nothing was kept. | no |
| `sexual-content` | 422 | This file shows or describes nudity or sexual content, so it was deleted and nothing was kept. | yes |
| `bank-card` | 422 | This photo shows a bank card, so it was deleted and nothing was kept. | yes |
| `id-document` | 422 | This photo shows an identity document, so it was deleted and nothing was kept. | yes |
| `personal-text` | 422 | This photo shows readable personal details, so it was deleted and nothing was kept. | yes |
| `child` | 422 | This photo shows a child, which this world doesn't allow, so it was deleted and nothing was kept. | yes |
| `words` | 422 | This file's words included personal details, so it was deleted and nothing was kept. | yes |
| `no-words` | 422 | We couldn't make out any words in this recording, so it can't be checked. It was deleted and nothing was kept. | yes |
| `violence` | 422 | This file shows or describes violence, which this world doesn't allow, so it was deleted and nothing was kept. | yes |
| `hate` | 422 | This file shows or says something hateful, which this world doesn't allow, so it was deleted and nothing was kept. | yes |
| `bad-language` | 422 | This file's words include language this world doesn't allow, so it was deleted and nothing was kept. | yes |
| `edited` | 422 | This recording was edited in a way we can't clean, so save it as a new recording and send that. Nothing was kept. | yes |
| `check-failed` | 503 | This file couldn't be checked, so it was deleted and nothing was kept. | yes |
| `timeout` | 504 | Checking this file took too long, so it was deleted and nothing was kept. | yes |
| `budget` | 402 | This world has used up its budget for files, so nothing was kept. | no |
| `busy` | 429 | Too many files are being checked right now. Please try again in a little while. | no |

An appeal token is given for every refusal reached after the hold, except the match, a `budget` stop, and any refusal of a photo whose matcher had not answered `clear`: until it does, the photo may be a match, which is never appealed, even when the matcher answers after the deadline.

## Policy by mode

| Finding | `invited` | `open` |
| --- | --- | --- |
| Nudity or sexual content, at any age | refused | refused |
| Bank card | refused | refused |
| ID document | refused | refused |
| Readable personal text | refused | refused |
| Personal details in the description or transcript | refused | refused |
| Sexual content in the description or transcript | refused | refused |
| Anyone named or identified in the description | refused | refused |
| A clothed child | passed | refused |
| Faces and plates | passed as they are | blurred |

The mode comes from the world's request. No option or environment variable turns off holding, a connected matcher, these refusals or cleaning. The author's filters add refusals on top, by that request, never in place of these.

## Hold, deadline, budget and counts

| Number | Value | Source |
| --- | --- | --- |
| Largest photo | 25 MiB | Decision: an iPhone 48 MP HEIC is under 25 MB. |
| Largest recording | 10 MiB | Decision: a 5-minute voice memo is under 10 MB. |
| Files admitted at once (waiting for their body or being checked) | 8 | Decision: one small service. |
| Sweep of the holding place | at start and every 60 s, the deadline (`sweepEveryMs`) | Decision: an item older than the longest deadline is no longer being worked on. |
| First wait between erase tries | 250 ms, doubling to 30 s (`eraseRetryMs`) | Decision: a store that is briefly busy is tried again soon, one that is down is not hammered. |
| Deadline per item | 60 s | Decision: no platform limit applies to a Node service, and 60 s covers one model call with time to spare. |
| Largest JSON body | 16 KiB | Decision (`JSON_LIMIT`): an appeal token is at most 4,096 characters. |
| Appeals kept | 1,000 | Decision: an owner reviews by hand, so a longer list is never read. The oldest decided appeal goes first, then the oldest open one. |

The hold lives only in process memory. It is never written to disk or to the store.

The owner sets `budgetMicrousd` in `DeskDeps`; `Infinity` sets none. Each paid adapter states the most one call can cost (`maxCostMicrousd(size)`, from the input's bytes or a recording's seconds and the output limit it sends). Before each paid call the desk reserves that maximum, atomically in its one thread, and refuses with `budget` when spent plus reserved plus that maximum would pass the budget, so calls running at once can't spend past it together. While a budget is set, the desk never calls an adapter that states no maximum: the item is `check-failed`. Each call settles to its actual cost when it returns, even after the deadline; a call that throws, or whose cost is unknown, keeps its whole reservation as spent. A call that never returns keeps its reservation held. A `budget` stop has no appeal. Each paid call is one attempt, because a lost answer can follow a request the service billed and a retry would spend past the reservation. Each paid adapter builds its own SDK client and sets one attempt itself (`maxRetries: 0`, `maxAttempts: 1`). It takes credentials, a region where the service has one, and a transport for tests; it takes no ready-made client and no retry setting, so there is nothing to misconfigure.

The counts are `held` (items that entered the hold), `passed`, `matched` and `refused` per category, with no content, and `paintings`: per world (the media pass's `iss`) and painter model, how many paintings passed their check and how many failed. They, the spend and the appeals are saved through the `Ledger` port after each upload, appeal and decision.

## Appeals

A sender posts the appeal token to `/appeals`. The desk records an `Appeal` with `id`, `refusal`, `world`, `sender`, `category`, `mode`, `at` and `status` (`open`, `upheld` or `overturned`). Posting the same token again returns the existing appeal. The sender reads the outcome with the token. The owner lists appeals and records a decision. No file survives a refusal, so the person who looks sees only the category, time and mode.

## HTTP routes

`createDeskServer(desk, { ownerToken })` returns a `node:http` server. Every answer is JSON with `cache-control: no-store`, but for a kept file. An unexpected error is `500 { "error": "internal" }`.

| Route | Authorization | Body | Answer |
| --- | --- | --- | --- |
| `POST /intake` | `Bearer <intake request>` | the raw file bytes | `200 { status: "passed", item, kind, keep, words, receipt }` or a refusal; the answer is also [kept for the world](#who-sends-a-file) |
| `POST /intake/answer` | `Bearer <answer request>` | none | `200 { item, status: "waiting" }`, `200 { item, status: "passed", receipt }`, `200 { item, status: "refused", category, reason }`, or `401 { error: "invalid-request" }` |
| `POST /appeals` | none | `{ "appealToken" }` | `201 { id, status }`, or `401 { error: "invalid-appeal" }` |
| `GET /appeals/<id>` | `Bearer <appeal token>` | none | `200 { id, status }`, or `404 { error: "not-found" }` |
| `POST /file` | `Bearer <file request>` | none | `200` with the file of an item that came from that world (`image/jpeg` or `audio/mp4`, `private, no-store`), `404 { error: "not-found" }`, or `401 { error: "invalid-request" }`. The world passes it to the one player it asked for and [keeps nothing of it](../../../docs/protocols/media-desk.md#opening-it). No address opens a file, and the desk gives no link to one |
| `POST /asset` | `Bearer <asset request>` | none | as `/file`, for a [file of the world's author](#the-authors-files), with its own type |
| `POST /erase` | `Bearer <erase request>` | none | `200 { erased: true }` once the item and any [answer kept for it](#who-sends-a-file) are gone, or `401 { error: "invalid-request" }` |
| `POST /items/missing` | `Bearer <compare request>` | `{ "items": [id, …] }`, at most 50 | `200 { missing }`, the ids asked that are not kept items, `400 { error: "invalid-items" }` or `401 { error: "invalid-request" }`; an error if the store can't answer for every one |
| `POST /items/missing` | One-use `media-inventory+jwt` signed like a comparison, with the runtime origin as issuer | `{ "inventory": true }` | `200 { inventory }` with item ids and world digests for that origin from the next 50 storage entries. The scan wraps at the end. |
| `POST /pictures` | `Bearer <media pass>` | `{ "answer", "before"?, "seen"? }`, at most 256 KiB | `200 { type: "image/svg+xml", svg, alt, view }`, `400 { error: "invalid-answer" }` or `422 { error: "nothing-to-show" }`; before the body is read, `403 { error: "media-not-allowed" }` without a valid pass naming `picture`, or `402 { error: "media-budget-spent" }`; see [Pictures](#pictures) |
| `POST /paintings` | `Bearer <media pass>` | `{ "answer", "before"?, "seen"?, "asked" }`, `asked` being `look` or `return`, at most 256 KiB | `200` a [painting](#paintings) or the drawn picture, `400 { error: "invalid-answer" }`, `422 { error: "nothing-to-show" }` or `409 { error: "superseded" }`; refused before the body as `/pictures` is; `503 { error: "media-part-off", part: "making" }` while making is off |
| `POST /strips` | `Bearer <media pass>` | `{ "panels": [answer, …], "before"? }`, 1 to 6 panels, at most 1 MiB | `200 { panels }`, each a painting or a drawn picture ([comic strips](#comic-strips)); otherwise as `/paintings` |
| `POST /why-strips` | `Bearer <media pass>` | `{ "chain" }`, at most 256 KiB | `200` a [Why strip](#why-strips) or the same chain in words, `400 { error: "invalid-chain" }` or `409 { error: "superseded" }`; before the body is read, `403` or `402` as for `/pictures`, with a pass naming `comic_strip`; `503` as for `/paintings` while making is off |
| `POST /sounds` | `Bearer <media pass>` | `{ "answer", "before"?, "seen"? }`, at most 256 KiB | `200 { type: "audio/mpeg", audio, transcript, view }` (`audio` base64), `400 { error: "invalid-answer" }`, `422 { error: "nothing-to-show" }` or `429 { error: "busy" }`; `404 { error: "no-sounds" }` when the look file gives no sound; before the body is read, `403` or `402` as for `/pictures`, with a pass naming `ambient_sound`; see [Sounds](#sounds) |
| `POST /budget` | `Bearer <budget request>` | none | `200 { spent }`, `spent` true once spent plus reserved has reached a set budget; or `401 { error: "invalid-request" }` |
| `GET /owner/counts` | `Bearer <owner token>` | none | `200 { held, passed, matched, refused, spentMicrousd, budgetMicrousd, paintings }`, `paintings` being `[{ world, model, passed, failed }]` |
| `DELETE /owner/items/<id>` | `Bearer <owner token>` | none | `200 { erased: true, told }` once the item is gone, [`told`](#telling-the-world) being whether its world took the message, or `404 { error: "not-found" }` |
| `GET /owner/appeals` | `Bearer <owner token>` | none | `200 { appeals: Appeal[] }` |
| `POST /owner/appeals/<id>` | `Bearer <owner token>` | `{ "decision": "upheld" \| "overturned" }` | `200 { id, status }`, `400 { error: "invalid-decision" }` or `404 { error: "not-found" }` |

Any `/owner/` path without the owner token answers `401 { error: "unauthorized" }`. `createDeskServer` throws on an owner token shorter than 16 characters (`MIN_OWNER_TOKEN_LENGTH`). A missing bearer never matches; a present one is compared by SHA-256 digest in constant time. An `/intake` without a valid request, or with a body past the cap, is answered with `connection: close` and its body is not read further. An unknown route is `404 { error: "not-found" }`.

## Who sends a file

Only the world. The desk serves no page and gives no link, and no player, app or model ever holds a token that opens `/intake`: the world checks its signed-in player on the request that carries the file, then signs an intake request that names them (`sub`) and the kind, and passes the bytes on as they arrive. The desk takes that request once and accepts nothing else, a media pass, an appeal token or another of the world's requests included. How a client sends a file, and who may, is in [the world side](../../../docs/protocols/media-desk.md#sending-a-file). Players need no way to reach the desk to upload; pictures and sounds are still asked for at its address.

Once the request has been read, the desk keeps its answer for the world, a pass with its receipt or a refusal with its category and sentence, before it answers. Since the request is spent at that point, a `busy`, `photos-off` or `budget` refusal is kept too. So a check that outlasts the sender's wait, or an answer lost on the way, is not lost to the player. Answers go through the `DeskAnswers` port: `memoryAnswers()` for one process, or `groveAnswers(store)` in the kept store as `answers/<item id>`, expiring with its GroveStore expiry. `main.ts` sweeps expired answers every minute, along with the used tokens. An answer is kept for 24 hours (`ANSWER_MS`; decision: as long as the holding place keeps a file, a day for the player to ask how it went). A pass's receipt holds the item's words, so an erase of the item erases its answer too, and is confirmed only once both are gone. A pass is readable only once its check is over: until then the world reads `waiting`. A pass taken back because its answer couldn't be kept within the deadline reads as its refusal from then on; once the write left behind settles, the desk erases what it left and keeps the refusal in its place, one step after another so that no slow erase loses the refusal, trying until the store confirms, and `close` waits for that. A read under way when that ends reads the store again. So that this holds for another desk on the store, or one started after a stop, a pass is recorded unfinished and counts only once `DeskAnswers.finish` is confirmed (`answers/<item id>/finished`, with no words in it). The desk asks for that only after the pass itself was kept within the deadline, and tries until the store confirms, `close` waiting for it too. An unfinished pass reads as `waiting`, so a write that lands after its deadline is never a pass to any desk; a desk that stops in between leaves an upload that ends unchecked, which its sender can erase.

The world reads an answer with an answer request signed by its own key, posted to `POST /intake/answer`. The desk gives the answer only when the request's `iss` and `sub` are the intake request's. Any other request, or a file with no answer yet or any more, reads `waiting`. Every answer names the `item` that upload gives, also when the answer has expired, so the world can erase an upload whose receipt it never saw.

## Ports and adapters

Every outside service sits behind a port in `src/ports.ts`; provider SDK types stay in `src/adapters/`.

| Port | Shipped adapter | Notes |
| --- | --- | --- |
| `KnownImageMatcher` | `noKnownImageMatcher` (`adapters/none.ts`) | `ready` is false, so photos are off by default. Matching against a hash list needs a partner's approval. |
| `ImageClassifier` | `rekognitionClassifier` (`adapters/rekognition.ts`, `@aws-sdk/client-rekognition`) | Four calls in parallel: moderation labels, faces with age range, labels and text. Minimum confidence fixed at 50, Rekognition's own default; no option raises it. Cost and stated maximum: 4 × 1,000 µUSD. |
| `Describer` | `anthropicDescriber` (`adapters/anthropic.ts`, `@anthropic-ai/sdk`) | Sends the JPEG with `DESCRIBE_INSTRUCTIONS` as the system prompt; `max_tokens` 512 by default. Only a finished answer (`stop_reason` `end_turn` or `stop_sequence`) with text counts; a refusal, a cut-off or an empty answer throws. Cost from the reported tokens at the prices the owner passes. Stated maximum: 5,000 image tokens, 2,048 for the system prompt (longer instructions throw) and 64 for framing at the input price, plus `max_tokens` at the output price. |
| `Transcriber` | `openaiTranscriber` (`adapters/openai.ts`, `openai`) | Sends the file as `sound.m4a`, never the sender's name. The configuration must state `billing`: `{ kind: "duration", microusdPerMinute }` or `{ kind: "tokens", inputMicrousdPerToken, outputMicrousdPerToken }`; there is no default and nothing is inferred. Cost from the reported usage of the declared kind; a usage that doesn't fit it, or none, throws, so the call keeps its whole reservation, and the adapter refuses every later call until its configuration is fixed; from then on it states no maximum, so a desk with a budget refuses before it reserves anything and a refusal sent nowhere costs nothing. Stated maximum, by duration: the recording's seconds, rounded up plus one, at the price per minute. By tokens it states no maximum, because the request can't limit its output tokens, so a desk with a budget never calls it. |
| `Judge` (the engine's `ShadowDecider`) | `gatewayJudge` (`adapters/judge.ts`, over `@clockgrove/model-gateway`) | Call ids over 1,024 bytes are replaced by their SHA-256. A call the provider took whose cost is unknown reports its gateway reservation, which the gateway charges. Stated maximum: the `maxCostMicrousd` the owner passes, the gateway route's reservation; with none it states no maximum. |
| `Keeper` | `groveKeeper` (`src/keep.ts`, `@clockgrove/grovestore`) | `keep(id, kind, bytes)` into the holding place under the desk's id, `finish(id)` (a conditional commit: only a still-held item becomes kept), `list()` of the holding place with each write's time, `eraseHeld(id)` (erases only while still held, in one step), `read` (finished items only), `erase` (resolves only when the store confirms the id is gone from both places). `tidy(olderThanMs)`, optional: removes what no listed file accounts for, in the holding store and, at start and hourly, in the kept store. |
| `Ledger` | `groveLedger` (`src/keep.ts`); `memoryLedger()` (`src/ledger.ts`) for tests | Epoch-fenced, below. |
| `PaintingShelf` | `groveShelf` (`src/keep.ts`) | `read(moment)` and `put(moment, painting)`: each painting that passed, in the kept store as `paintings/<moment>`. |
| `Mixer` | `assetgroveMixer` (`adapters/assetgrove.ts`, `mixScene` of `@clockgrove/assetgrove-make` 1.6.0) | Mixes the look file's sounds into one MP3, locally and free, at 24 kHz, −16 LUFS ±1 and −1 dBTP (`SOUND_PROFILE`; decisions: a third of CD rate's bytes, and the common loudness for speech and ambience on phones). The library encodes MP3 itself, so no FFmpeg is needed. `seconds` measures one file. Loaded only when the look file gives sounds. |
| `Maker` | `assetgroveMaker` (`adapters/assetgrove.ts`, `@clockgrove/assetgrove-make` 1.6.0) | Makes a picture or a sound and reads a picture; see [Making](#making). Loaded only when making is turned on. |

The Rekognition adapter reads findings this way:

- Sexual content: a moderation label, or its parent, named `Explicit`, `Explicit Nudity`, `Explicit Sexual Activity`, `Sex Toys`, `Non-Explicit Nudity` or `Obstructed Intimate Parts`.
- Bank card: the label `Credit Card`. ID document: `Id Cards`, `Passport` or `Driving License`.
- Plates: the instances of the label `License Plate`. A `License Plate` label with no instances comes back as a box of four `NaN`s, and a missing coordinate of any box as `NaN`, never zero; an `open` world refuses either.
- Child: a face whose `AgeRange.Low` is under 18. A face with no age range also counts.
- Violence (refused only under the violence filter): a moderation label, or its parent, named `Violence`, `Graphic Violence`, `Physical Violence`, `Weapon Violence`, `Blood & Gore` or `Explosions and Blasts`.
- Hate symbol (refused only under the hate filter): `Hate Symbols`, `Nazi Party`, `White Supremacy` or `Extremist`, by name or parent.
- Text: the `LINE` detections.

Facts still to check: the Rekognition price ($0.001 per image, Group 2, first tier, US East) and the label names were written from the AWS documentation without reaching aws.amazon.com. Counting a face as a child when `AgeRange.Low` < 18 is a cautious reading of a range, and it refuses some adults in `open` mode.

## Cleaning

`src/clean.ts` makes a fresh copy from the pixels or the sound itself.

A photo is decoded by sharp 0.35.6, turned upright with `rotate()` (EXIF orientation), converted from its embedded profile (an iPhone's Display P3) to sRGB and read as 8-bit pixels. A new JPEG at quality 85 is built from those pixels alone, with transparency flattened onto white. Nothing else is carried over: EXIF (location, device, time), XMP, IPTC, the colour profile, thumbnails, auxiliary images and edit history are gone. The file name never reaches the desk, because the body is raw bytes.

HEIC is decoded by `heic-decode` 2.1.0 (`libheif-js`, WebAssembly), because sharp's prebuilt libvips reads AVIF but not HEVC HEIC. libheif applies the `irot` rotation. sharp reads the header first and refuses an image over 50,000,000 pixels (decision: an iPhone's largest photo is 48 MP). The decoded pixels carry no profile, so the desk wraps them in a PNG with the source profile in an `iCCP` chunk before the sRGB step ([ADR](../../../docs/adr/2026-12-22-media-desk-png-icc-profile.md)).

`blurBoxes` blurs each box with a Gaussian sigma of the shorter side ÷ 20 (at least 1) and builds a fresh JPEG again.

A recording is repackaged by `mediabunny` 1.66.8 into a new MP4 container. The AAC frames are copied, not re-encoded, because a re-encode only loses quality. The packets go into a new audio track built from the codec alone, so the input track's name, language and disposition are not carried over. A recording must hold exactly one track, an audio one: with two the desk can't know which the sender meant, so it refuses (`unsupported-type`). The desk reads the boxes on the way to the track's edit list itself, because mediabunny applies an edit's start but not its end, and it accepts a file only if each scan accounts for every byte: the file's top level, the movie, the track, its media and its edit box must each be filled exactly by their boxes. A trailing byte, a box that runs past its parent, a size of zero or one smaller than its header, an unknown version, or more entries declared than are present refuses the recording, and nothing after it runs. The function that copies the sound takes the edit range only this parser makes, so the check can't be skipped ([ADR](../../../docs/adr/2026-12-22-media-desk-mp4-edit-list-reader.md): mp4box's lenient parser read past a short edit list and skipped what it didn't know). The cleaner accepts only what it fully understands: no edit list, or exactly one edit of the media at normal speed, whose start and end are applied, so only packets that play are copied and sound an edit removed is gone (a packet the start cuts through stays whole, at most one AAC frame). Every other edit list is refused `edited`: an empty edit anywhere, a second edit, another speed, a list with no edits, one whose bytes don't match what it declares, or another version. A failure before the edit box (in the movie, track or media) is refused `unsupported-type`; for a damaged file either name is true, and both keep nothing. A test damages the Voice Memos sample's header boxes in a few hundred seeded ways and gets either a refusal or a copy of exactly the packets that play. No tags are written (no title, device, memo id or file name) and the creation time is zero.

The cleaner recognises HEIC by the brands `heic`, `heix`, `mif1`, `msf1` and `hevc`, and M4A by `M4A `, `isom` and `mp42`. Tests use a real iPhone 7 HEIC and a real Voice Memos recording.

## Words

`src/words.ts` checks every description, transcript and line of readable text in a photo:

1. The engine's `findSensitiveText` (`@clockgrove/runtime/sensitive-text`): payment cards, bank accounts, private keys and API keys. There is no authored-content exemption.
2. The engine's `judgePersonalDetails` (`@clockgrove/application`) over all `PERSONAL_DETAIL_KINDS`, with no world names or places. Any kind found refuses, including `full_name`, because no sender can confirm a detail is theirs. An unjudged answer refuses too.
3. The desk's own questions (`WORDS_QUESTIONS`), asked in the same judge call: `sexual_content` for descriptions and transcripts, and `names_person` for descriptions, which catches a single first name or a name read from a badge that the engine's `full_name` question lets through. Each must be answered no; a missing answer refuses. The engine's own `sexual_minors` answer refuses too.

A description must be non-empty. A transcript must hold clear words, a letter or digit once bracketed notes such as `[music]` are taken out; one that doesn't is refused `no-words`, with an appeal, and no setting lets it through.

The describer is told: "Describe what the photo shows in one to three plain sentences. Never identify, name or guess who anyone is, their age, or anything personal about them. Do not copy any readable text that looks personal, such as names, addresses, phone numbers or account numbers."

`MEDIA_WORDS_POLICY` is the desk's own decision, because the runtime exports no policy constant:

| Field | Value |
| --- | --- |
| `policyVersion` | `media-words@1` |
| `modelAlias` | `media.words`; the operator routes it to a model |
| `model` | `operator-routed` |
| `confidenceThreshold` | 6500 basis points |
| `maxCostMicrousd` | 1000 |

## The author's filters

A world's pack may turn on three optional filters in its [bringing rules](../../../packages/world-pack-sdk/docs/visitor-policy/bringing.md); the world signs them into each intake request's `filters`. Each is off unless the author turned it on, and the desk has no setting of its own for them.

They run only once every fixed check has passed (`src/filters.ts`), so a file a fixed check refuses is refused with the same category, after the same judge call, whichever filters are on.

| Filter | Photo | Recording | Category |
| --- | --- | --- | --- |
| violence | the classifier's violence finding | the judge's `violence` question on the transcript | `violence` |
| hate | the classifier's hate-symbol finding, then the judge's `hate` question on the readable text | the judge's `hate` question on the transcript | `hate` |
| bad language | the author's words in the readable text | the author's words in the transcript | `bad-language` |

- The word list is the author's own data: the desk ships none. A word or phrase matches as a whole word, ignoring case, after Unicode NFKC on both sides: no letter, mark or digit may touch it, and spaces in a phrase match any run of white space. It is checked before any judge call, and costs nothing.
- The `violence` and `hate` questions (`FILTER_QUESTIONS`) go in their own judge call, with prompt version `media-filters@1` and the `media.words` alias, apart from the fixed checks' call. The call is made only when one of them is on and the file has words, and its cost is reserved from the budget like every paid call. A question left unanswered refuses `check-failed`.
- The description the desk writes is not filtered: it is the desk's own words, not the sender's.

`src/filter-examples.ts` holds a made-up example set: transcripts, photo text and made-up Rekognition moderation answers, each labelled with the filters that should refuse it. `filterReport(judge)` runs each example through the desk's filter step with one filter on at a time and reports, per filter, the examples it missed, those it refused wrongly and those the judge left unanswered. The word list is checked by the desk's own code; the violence and hate numbers are as good as the judge passed in.

## Keeping through GroveStore

`src/keep.ts` keeps over two GroveStore 1.2.0 stores in the owner's bucket. Blobs are content-addressed under one `sha256/` prefix per store, and a bucket's expiry rule can only target a prefix, so there are two stores:

- The **holding store** (`MEDIA_DESK_HOLD_URI`) keeps each upload as the named file `held/<id>` under the random id the desk chose, with a GroveStore expiry a day out. The owner's bucket must carry an expiry rule of one day on this prefix, so its files go even if the desk never runs again. A world's deploy puts the holding store under `hold/` in the desk's bucket, which carries that rule.
- The **kept store** (`MEDIA_DESK_KEEP_URI`) keeps finished items as `items/<id>`.

GroveStore 1.2.0 has no conditional put. Its one atomic conditional step is `removeIf` on a blob, which S3 sends with `If-Match`. Each id therefore has up to two marker blobs in the kept store, whose bytes name the id and nothing else:

- The **hold token**, written by `keep`. `finish` and `eraseHeld` both try to remove it, and the one that removes it decides.
- The **kept key**, written by `finish` only after it removed the hold token. It is the lasting proof that a finish decided, so an erase whose answer was lost is never read as a finish. `erase` removes it first, so a write that lands later never makes a kept item.

An item is kept when its `items/<id>` entry and its kept key are present and its hold token is gone.

| Call | Steps |
| --- | --- |
| `keep` | Writes the hold token, then `held/<id>`. |
| `finish` | Copies `held/<id>` to `items/<id>`, then removes the hold token. If something else removed the token first, it erases the id and throws, so a finish that lands after an erase makes nothing. It then writes the kept key, checks `items/<id>` once more, and only then erases the held copy. Every kept file's bytes are its own: the cleaner adds 16 fresh random bytes where players ignore them (a `COM` segment in a JPEG, a trailing `free` box in an M4A), made from neither the file, the item id nor the player. So no other item ever names an item's blob, and the blob's hash is not made from the picture alone. |
| `eraseHeld` | Removes the hold token. If it removed it, or there is no kept key, it erases the id. Otherwise it erases only the held copy a finish left, so a stale listing never erases a kept item. |
| `read` | Only for a kept item: its bytes as they leave the store, for at most 300 s (decision: the largest photo then needs under 1 Mbit/s). |
| `erase` | Removes the kept key and the hold token. The held file and its kept copy have the same bytes, so the same hash. It reads the held entries first and the kept entries second; a finish drops its held entry only after its kept one is published, so one of the two reads sees the hash. It records the union of their hashes in `erasing/<id>` before any entry goes; the record is written already expired, so only a sweep drops it and no removal journal is ever left for it. It then erases those entries with `files.erase(id, { keepWrittenWithinMs: 0 })` and finishes any removal GroveStore journaled and left (`removeName`). It sweeps each recorded hash in both stores (`files.sweep` bounded to that hash, `checkMarkers` on), which removes a marker whose entry is gone (GroveStore writes the marker before the name, so a failed name write leaves one) and then the blob. It reads both stores to confirm nothing is left, and only then drops the record with a sweep of the record's own hash. A blob delete that failed is found again from the record, after a restart too. |
| `tidy` | GroveStore's own `files.sweep({ delete: true, checkMarkers: true })` over the holding store, for what is older than the deadline. At start and then hourly it also looks through the kept store: it finishes every recorded erase older than the deadline, erases each `items/<id>` older than the deadline that is not a kept item, and sweeps the kept store for blobs no entry uses (a write that landed without its name, a replaced ledger snapshot) and markers no held or kept item needs. That sweep also drops expired used-token claims and every erase record; a record dropped while its erase was still failing loses nothing, as its blobs are then unused and the sweep deletes them. |

### Telling the world

A kept item carries its world and sender, so `DELETE /owner/items/<id>` can say whose it was. The desk erases a page upload's kept answer, then the item. Then it posts a gone message to `/v1/runtime/media/gone` at the address the world's `iss` names, or at `MEDIA_DESK_WORLD_URL`: one attempt, at most 10 s, no redirect followed. `told` is false when the world didn't take it, or for an item kept before items carried their world. That world finds the item missing when it next compares its ids with the desk's ([the world's side](../../../docs/protocols/media-desk.md#when-the-desk-deletes-it)).

### What the stores record

The holding place is the durable record of each id before its write. A restarted desk's first sweep erases every id that has no finished item, and every late or partial write in either store.

Every store call carries its own time limit (`STORE_CALL_MS`, 20 s). The holding and kept stores must be different places, neither inside the other: `main.ts` and `groveKeeper` compare their locations with repeated and trailing slashes and the query left out. `main.ts` also refuses a store whose versioning isn't reported off (a local `file` or `memory` store keeps no versions): a delete on a versioned bucket leaves the file readable as an older version.

**Used tokens.** A claim writes its own entry `used/<sha256 of jti>/<random>`, which expires with the token, then lists that prefix, each call within its limit. It wins only if its own entry is the only one there and the token is still unexpired after the listing. The sweep removes only expired claims, so no earlier claim can have been swept before that listing. Two claims at the same moment can both lose. That refuses one honest request, but a token is never accepted twice. `sweep(at)` erases expired claims, and `main.ts` runs it every minute. A claim that fails or doesn't answer within the deadline gets the sender `check-failed` or `timeout`.

**Ledger.** At load a desk claims the epoch `desk/epochs/<n+1>` the same way, and refuses to start if another desk claims it at the same moment. It then reads the highest epoch below its own that saved. Each save writes a new snapshot to `desk/ledger/<n+1>`, with a random value in it so two snapshots never share a blob, and then lists the claims: once a higher epoch is claimed, the save fails with `LedgerFenced`, every later save fails too, and a fenced desk erases nothing. Before writing, it lists what the save replaces: every other snapshot under its own epoch and every entry of an older epoch (a displaced desk's late snapshot included). The new snapshot carries the id of each, with the ids earlier saves have not yet confirmed gone, under `retiring`. Only after the fence check does it erase them, by id; an erase that fails at any step, its last removal journal included, doesn't fail the save and stays in `retiring` for the next save. GroveStore removes an entry's name before its journal, so once the name is gone only the id leads to the journal; a desk that restarts takes `retiring` from the snapshot it loads. A later desk writes its claim before it reads, and a save lists after it writes, so either the later desk reads that save or the save sees the later claim. With a budget set, each paid call's reservation is saved (as spent) before the call goes out, and a call whose save fails is not sent and is refused `check-failed`. So two desks never spend against one balance, and a desk that stops before a call settles leaves its whole reservation on the books. Loading fails closed: when an older epoch has a ledger entry but no snapshot can be read, the desk doesn't start; it starts empty only when no ledger entry exists at all.

## The author's files

The photographs, recordings and films a world's author gave its things ([found media](../../../packages/world-pack-sdk/docs/visitor-policy/found-media.md)) are in one directory of the desk's image, `MEDIA_DESK_AUTHORED_DIR`, staged there by the world's deploy (`src/authored.ts`). Its `index.json` maps each asset id to `{ "file", "type" }`: a file beside it and the media type the pack's build read from it. The index is read once, when the desk starts. `POST /asset` sends one file, exactly as the author gave it, to the world's signed request for its asset id, accepted once. Nothing lists the files, and an id the index lacks is `not-found`. They cost no budget and are never erased: a later deploy replaces them.

## Running the desk

`pnpm --filter @clockgrove/media-desk start` runs `src/main.ts` through the repository's TypeScript loader hooks. The desk's container image (`Dockerfile`, built from the repository's root) runs the same command. A world's deploy builds it and sets every setting below from the world's environment ([running a world's desk](../../../docs/runbooks/media-desk-deploy.md)). It reads its configuration from the environment and checks it before it starts. A missing or empty setting is named with the parts that need it, never by value. No setting gives the desk a ready-made SDK client or a retry count.

### Parts

The desk has three parts, turned on separately in `MEDIA_DESK_PARTS`, comma-separated: `pictures` (drawn pictures), `uploads` (players' photos and recordings) and `making` (made pictures and sound). Each part asks only for what it uses, and the desk reads no setting of a part that is off.

- **Off answers plainly.** A route of a part that is off answers `503 { "error": "media-part-off", "part" }` and reads nothing the sender sent. `POST /pictures` and `POST /sounds` belong to `pictures`, because a sound is mixed from the look file and costs nothing, as a drawn picture is. `POST /paintings`, `POST /strips`, `POST /why-strips`, `POST /radio` and `POST /ambience` belong to `making`. The intake, answer, appeal, file, erase and owner-appeal routes belong to `uploads`. `GET /owner/counts`, `POST /budget` and `POST /asset` belong to the whole desk. With `making` off, `Desk.make` and `Desk.read` answer `off`.
- **Off loads nothing.** Each part's providers are loaded by a dynamic `import()` only when it is on: the upload checks (`src/checks.ts`: Rekognition, Anthropic, OpenAI and the gateway judge) and Assetgrove's library (`src/adapters/assetgrove.ts`). A desk with drawn pictures alone loads none of them.
- **Uploads take every check.** Every upload check's settings are required, so no check can be turned off by leaving out its key: the desk does not start without all of them.
- **A budget, never a default.** Uploads and making call paid services, so each needs `MEDIA_DESK_BUDGET_MICROUSD`. Drawn pictures cost nothing and take no budget; a desk with them alone has no budget to spend.
- **Storage only where kept.** Uploads and making keep their ledger, used tokens and kept files in the kept store; uploads also hold files in the holding store. A desk with drawn pictures alone keeps nothing and holds its used tokens in memory.

| Setting | Parts | What it holds |
| --- | --- | --- |
| `MEDIA_DESK_PARTS` | all | The parts that are on: `pictures`, `uploads`, `making`. |
| `MEDIA_DESK_WORLD` | all | The world's id, for the judge's attribution. |
| `MEDIA_DESK_WORLD_PUBLIC_JWK`, `MEDIA_DESK_PRIVATE_JWK` | all | The world's public Ed25519 key, and the desk's private one. |
| `MEDIA_DESK_OWNER_TOKEN` | all | The owner's bearer token, at least 16 characters. |
| `MEDIA_DESK_PORT`, optional | all | The port; 8080 when unset. |
| `MEDIA_DESK_WORLD_URL`, optional | `uploads` | Where to [tell the world](#telling-the-world) of a deleted item, for a world whose requests don't name its address: `pnpm dev:world`. https, or http on this machine. |
| `MEDIA_DESK_AUTHORED_DIR`, optional | all | The [files of the world's author](#the-authors-files) with their index; a world's deploy sets it when the pack carries any. Set, the desk refuses to start unless every file the index names is there. |
| `MEDIA_DESK_LOOK_DIR`, optional | `pictures`, `making` | The world's `picture/` directory, holding its look file; a world's deploy sets it when the world has one. Unset, there is no radio play and every picture is the plain map; set, the desk refuses to start unless the look file there is whole. |
| `MEDIA_DESK_KEEP_URI` | `uploads`, `making` | The kept store, as a GroveStore `s3://` URI (AWS S3, or Cloudflare R2 with `endpoint`). |
| `MEDIA_DESK_STORE_ACCESS_KEY_ID`, `MEDIA_DESK_STORE_SECRET_ACCESS_KEY` | `uploads`, `making` | The key GroveStore signs the bucket's requests with, apart from Rekognition's. |
| `MEDIA_DESK_BUDGET_MICROUSD` | `uploads`, `making` | The budget, a whole number of µUSD. |
| `AI_GATEWAY_API_KEY` | `uploads`, `making` | The Vercel AI Gateway key: the personal-details judge's, and making's. |
| `MEDIA_DESK_HOLD_URI` | `uploads` | The holding store, a different place from the kept store, neither inside the other. |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`; `AWS_SESSION_TOKEN`, optional | `uploads` | Rekognition's region and credentials. |
| `ANTHROPIC_API_KEY`, `MEDIA_DESK_DESCRIBE_MODEL`, `MEDIA_DESK_DESCRIBE_PRICE` | `uploads` | The describer, with `{ "inputMicrousdPerToken", "outputMicrousdPerToken" }`. |
| `OPENAI_API_KEY`, `MEDIA_DESK_TRANSCRIBE_MODEL`, `MEDIA_DESK_TRANSCRIBE_BILLING` | `uploads` | The transcriber, with its declared billing: `{ "kind": "duration", "microusdPerMinute" }` or `{ "kind": "tokens", "inputMicrousdPerToken", "outputMicrousdPerToken" }`. |
| `MEDIA_DESK_JUDGE_MODEL`, `MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK` | `uploads` | The personal-details judge's route through Vercel AI Gateway, with `{ "input", "output" }`. |
| `MEDIA_DESK_MAKING` | `making` | `{ "painter": { "model", "maxMicrousd" }, "sound": { "model", "maxMicrousd" }, "reader": { "model"?, "maxMicrousd" }, "speech"?: { "maxMicrousd" }, "check"?: { "maxMicrousd" } }`, on `AI_GATEWAY_API_KEY`. The reader defaults to `google/gemini-3-flash`; the desk refuses to start when it is the painter. `speech` and `check` come together or not at all, each the most per line (`check` at least 544, what Assetgrove's `checkSpeech` reserves for the 30 seconds it takes at most); without them no radio play is spoken. `speech` covers the dearest voice the look file names: Assetgrove refuses a line of `openai/tts-1` that would cost more, but knows no price for `google/gemini-3.8-flash-tts` and reserves the whole amount. See [Making](#making). |
| `MEDIA_DESK_SOUND_SET`, optional | `making` | The owner's own sound set, a directory with `set.json`, replacing the ready-made one; a world's deploy sets it when the world has `sounds/set.json`. See [Radio play](#radio-play). |

The desk ships without a known-image matcher and refuses photos with `photos-off` by default. Only on a world you run yourself, set `MEDIA_DESK_ALLOW_UNMATCHED_PHOTOS=true` with `uploads` enabled to accept photos without one. Known illegal images are not matched. If you learn of one, you must report it. In the US, use [NCMEC’s CyberTipline](https://report.cybertip.org/). The desk warns at startup. All other checks still run, including the sexual content check. A refusal without matcher clearance carries no appeal. A connected matcher always runs first.

## Making

The desk is the one way in for making pictures and sound. Painting, the radio play and comic strips call `Desk.make` and `Desk.read` and build no making route of their own. The `Maker` port (`src/ports.ts`) makes an `image`, `sound-effect`, `ambience` or `music`, has a second model read a picture into a form through the caller's `decode`, speaks a radio play's lines (`speak`) and checks a spoken line against its words (`checkLine`). The production adapter calls `make`, `readPicture`, `speakConversation` and `checkSpeech` of Assetgrove's published library, `@clockgrove/assetgrove-make` 1.6.0. The library supplies the model routes, reference labelling, the per-call spending cap and the AI marks; the desk adds none of its own.

- **Off unless set.** Only `apps/media-desk` depends on the library. Only `startDesk` with the `making` part on loads it, by a dynamic `import()`. Otherwise every call answers `off`, as it does once the desk is closing. The engine, the world and the game clients never load it.
- **One budget.** Each call reserves its route's `maxMicrousd` (speech: per line, for every line of the call) through the same reservation as the desk's checks, before it goes out, and is refused `budget` when spent plus reserved plus that maximum would pass the owner's budget. So calls running at once, uploads included, can't spend past it. The library caps the call at the same figure. It settles at the reported cost. A call whose cost is unknown (a timeout, a cancellation, a provider failure with no receipt) keeps its whole reservation. `close()` waits for every making call.
- **Cancel.** The caller's `signal` bounds each call; the desk adds no deadline of its own, because painting can take longer than an upload's check. Once the signal aborts the answer is `cancelled`. A result that lands after that is zeroed and dropped, never returned or kept.
- **No player media.** The desk keeps the SHA-256 of every file a player sent, its clean copy and its kept copy, for the life of the process. A reference or picture with one of them is refused `player-media` before any call. Callers take references from world art and from what the desk made.
- **Nothing logged.** The desk and the adapter log nothing a call carries. The library's provenance holds the prompt, so it never leaves the adapter: an answer is bytes, media type and cost. The library's AI mark records only the source type.
- **Two models.** The reader is never the painter. The reader is `google/gemini-3-flash` unless the owner sets another: in Assetgrove's test with real models it read lettering exactly, misspelt signs included, where `openai/gpt-4.1-mini` misread 2 of 25. A reading that fails, whose answer isn't JSON or that the caller's `decode` rejects, is read once more before anyone pays to paint again. Comparing the answer with what was asked is the caller's job.
- **Offline tests.** `test/making.journey.test.ts` runs the real adapter on recorded answers (`test/fixtures/making/answers.json`) through the library's own replaceable `provider`.

## Pictures

After a move, a player can ask the desk for a picture of what they perceive. The desk draws it by code from the world's painted pieces; the engine and the world pack know nothing about pictures and never read the look file.

### One record

`POST /pictures` takes `{ answer, before?, seen? }`: the `PrivateGameAnswer` the game gave this visitor now, the one it gave them before, both checked with the client SDK's `decodePrivateGameAnswer`, and `seen`, the ids of the things and people all their earlier answers showed (a list of strings, else `400`). `buildView` (`src/picture/view.ts`) makes one record from them and nothing else: the place, its light, its ways out and where they lead, the things in view (`look.entities`), each thing in or on another with that `holder` (the entry's `container`), the things carried (`inventory`), the people present other than the visitor, and, given `before`, what changed since: whether they moved (`moved`), the place they came from when it was lit (`from`; a dark place's answer names no place), the light before, lights now burning or out, things taken from view or after a find by touch (`taken`), come by otherwise (`gained`) or put down (`dropped`), things no longer in view (`gone`), handles shown both times whose things in view another thing now holds or no longer holds, or that now lie loose or no longer do (`held`; only a holder both answers show, since a holder not yet found is not named; for a group's shared handle it says where some of its things are, never which), people who left (`left`) and, unless they moved, things come into view (`appeared`) and people who joined them (`joined`). Whether they moved is decided by the answers' `moves`, which a private game gives so that a light lit or put out in the dark is no move and a move between dark places is one; answers without it (caves, expeditions) are compared by place name. Given `before` and `seen`, a thing or person is marked new only when neither `before` (anywhere it names one: in view, carried, present, `found` by touch, in an offer or a fact) nor `seen` holds it, so nothing the visitor was shown or held before is new again. A hidden thing in a `group` goes by its own handle (`visitor-object-<n>`) in the dark and by its group's (`visitor-group-<n>`) in the light, and no answer says which group it is of. So a handle of one form is not new when one of the other form was shown, and after a move or a change between dark and light it is not said to have been taken, gained or lost either. Things sharing a group's handle are counted: one is taken or put down only when the number carried changed. Without `seen` the desk can't know what they were shown, so it marks nothing new. Answers of two visitors or two games are refused, so nothing another visitor perceived reaches the record. An answer whose look failed has no picture (`422`). The desk keeps nothing between requests.

The picture (`src/picture/draw.ts`) and the alt text (`src/picture/alt.ts`) are made only from that record and the look file. The alt text names every fact the picture shows: the place and its light, each way out and where it leads, each thing with what holds it ("held by …"), whether it burns and whether it is new, each person, and the change since the last look: "you came from <place>" or, out of the dark, "you moved", and "nothing changed" only when nothing did. The answer carries the record as `view`. In a look file's picture a held thing sits on the token of the thing at the bottom of its holders, stacked half a token up; one whose holder has no slot counts in the `+N`. A holder the player carries has its token, and what it holds, in the carried row. A thing put down in view, held or loose, is never "no longer in view".

### Notebook board

Call `MediaDeskPictures.board(page, ended?)` with the visitor's [notebook](../../../docs/protocols/notebook.md).
Combine pages oldest first for one board within the picture request limit. For the same visitor and game,
pass the corresponding `shared_games` ended record. Only its released `knowledge.words` adds
“What really happened”. The game controls release. The desk cannot look up a player or open the curtain.

`POST /pictures` accepts `{notebook, revealed?}` under the shared world's picture pass and budget.
It returns `{type, svg, alt}` or refuses a malformed page. As with turn pictures, the caller supplies
the answers and the desk has no independent record to verify them against. It keeps no copy.
Show the SVG at 320 pixels wide and scroll vertically. Each thread has a word and a stroke pattern.
Saw covers direct perceptions except sound (Heard). Told pins only the speaker, even when they name
places or people. A reported guess has a dotted Told · Guessed thread. Each claim keeps its own source.
Without a matching painted sign or token the pin is its name alone.

### The look file

A world's author writes `picture/look.json` in the world's own repository, with the pieces as files beside it. It is not the scaffolder's art-direction `look.json`. Every field is required unless noted; any other field refuses the file.

| Field | Meaning |
| --- | --- |
| `kind` | `board`, `map` or `card`. A map places places in pixels, a board in cells of `cell` pixels, a card draws the current place alone in the middle. |
| `style` | The style in words, up to 2,000 characters. |
| `size` | The picture's width and height, 64 to 2,048 pixels. |
| `cell` | A board's cell in pixels; only for a board. |
| `tile`, `token`, `sign` | The drawn size of a place, of a thing, person or the visitor, and of a sign. |
| `places` | By the place's name as the answer gives it: `at` (not on a card), `short`, the short name drawn under it (up to 24 characters), and `sign`, the key of its sign piece. |
| `slots` | Where things sit: `you`, `things` and `people` relative to the current place's centre, `carried` in the picture. |
| `pieces` | Which piece shows which state: a key to a PNG or SVG file inside the directory, at most 256 KiB. |

The keys every look file gives are `place.daylight`, `place.lantern` and `place.dark` (the current place by its light), `place.near` (a place one way out leads to), `you`, `person.visitor`, `person.inhabitant`, `thing`, `thing.lit` (a burning light) and `new` (drawn on the corner of anything new since the last look). `thing:<id>` gives one thing its own piece. A map or board draws the current place and the places its ways out lead to, joined by lines, each with its sign and short name, and never another place of the look file. More things than slots: the rest are counted as `+N`, and the alt text names them all.

Swapping the style changes the look file's `style` and its pieces, and nothing else: the same record gives the same pieces at the same places in either style.

### The plain map

A world without a look file, or a place its look file doesn't name, gets the plain labelled map: the place, its light and up to five things in a box (with more, four and a count of the rest, held things first; a held thing past the four gets a line of its own below), each way out in a box by its compass direction (`up` and `down` take northeast and southwest when free; other names take what is left, eight at most, the rest counted), joined by lines, and lines for what is carried, who is here and what changed. Its labels are the alt text's own words. Every label is wrapped to the room it has, counting each ASCII character one em wide and any other two (decision: the widest a sans-serif glyph draws), and the boxes and the picture's height grow to hold the lines, so no text reaches the picture's edge however long.

### Same bytes

For a turn answer, `POST /pictures` also accepts `"format": "png"`. It returns `{ type: "image/png", image, alt, view }` with the same drawing at its original size encoded as base64 PNG. The world requests this for MCP apps that show pictures.

By default the picture is SVG, written by the desk ([ADR](../../../docs/adr/2026-12-23-media-desk-svg-pictures.md)); pieces are embedded as data URIs. The same record and pieces always give the same bytes.

### Words first

The desk draws only for the holder of the world's media pass naming `picture` while the owner's budget is unspent, and checks both before it reads the request, so a refused one makes and spends nothing ([what a visitor is shown](../../../docs/protocols/media-desk.md#what-a-visitor-is-shown)). The client SDK's `MediaDeskPictures` keeps the latest Settings read (`useSettings(view)`) and sends its pass. `turn(answer, before)` hands back the answer at once and the picture as its own promise. Its `AnswerHistory` keeps the ids of the things and people each answer handed to it showed, for the current game and visitor only (another game or visitor starts afresh, and an answer before that is another's is neither kept nor sent). It sends them as `seen` only when it was handed every turn from turn 0: after a gap, such as an app reloaded mid-game, it can't vouch for the history, so it sends no `seen` and nothing is marked new. That promise resolves `null`, and never rejects, when media is off (no desk address) or the latest read does not allow pictures (in both, no request is made), when the desk is down or refuses, and after `waitMs`, 5 s by default (decision: a later picture is no longer about the move just made). The words never wait for it. When the read's [`forms`](../../../docs/protocols/settings.md) names `descriptions`, a picture, painting or strip whose `alt` is blank is `null` too, so an app that takes descriptions gets none without one.

## Paintings

A look around, or a return after something of the player's changed, can bring a painting of what the player perceives instead of the drawn picture (`src/picture/paint.ts`, `src/picture/painting.ts`). The painter and the reader are the [making](#making) routes, so painting is on only with `MEDIA_DESK_MAKING`, and every call goes through `Desk.make` and `Desk.read`: it reserves from the owner's one budget and stops at it, and the library labels each picture it makes.

### When

The client says why it asks: `asked` is `look` or `return`. A move asks `/pictures` and is never painted. A `return` is painted only when the record shows a change since the answer before (anything the alt text's "Since your last look" would name) or the answer lists `changes`, or when there is no answer before; otherwise the answer is the drawn picture (`why: "unchanged"`).

In the dark nothing is painted and no call is made: the answer is one fixed dark picture (`DARK_SVG`, alt `It is dark.`, `why: "dark"`), the same bytes in every dark place, with no record.

### What is asked

The facts come from the record alone (`factsOf`): the place, each way out by the place it leads to (or its exit), each thing in view and carried with whether a light burns and what holds it, each person, and the light's amount left (`lightLeft`). Things that share a name, state and holder are one piece with their count, and the amount left is a number: quantities are painted as numbers, never as so many copies. A name is 1 to 64 characters (`MAX_PAINTED_WORDS`; decision: a name lettered on a piece); a longer one is not painted.

The request keeps the facts and the style apart: `prompt` holds the facts in fixed words (`factsPrompt`), `style` holds the look file's `style`, and nothing else differs between two styles. The references are the drawn picture of this moment as a PNG (`layout`) and the look file's pieces this record draws with (`piece`, labelled by key), rasterised by sharp, because Assetgrove takes container images. No earlier painting is ever a reference.

### The check

The reader reads the painting into a form (`decodeForm`): `{ light, pieces }`, `pieces` being `"nothing"` or a list of `{ kind, words, number?, lit?, holder? }`, `kind` one of `place`, `way`, `thing`, `carried`, `person` and `gauge`, `holder` the words of the piece it is in or on. Any field may be `"cant-tell"`. The reader is never given the facts. Code then compares the form with the facts (`compare`): words after Unicode NFC and trimming, every piece once, nothing more or less. Only an exact match is sent; `"cant-tell"` anywhere fails the painting. A reading allows 4,096 output tokens (`READ_TOKENS`; decision: a busy place's form is far shorter).

Before the first painting the reader must read a board drawn by code, where the truth is known (`factBoard`: each piece's kind, words, number, state and holder in a row). Until it has read one exactly, nothing is painted; a misreading keeps painting off until the desk restarts (`why: "unqualified"`, counted as a failure), and a call that fails leaves it to be tried on the next look.

A painting is sent only if its file carries Assetgrove's AI mark (IPTC `trainedAlgorithmicMedia`; otherwise `why: "unmarked"`).

### The answer

A painting that passed: `{ painted: true, madeBy: "ai", type, image, alt, view }`, `image` its bytes in base64 and `alt` the record's alt text after `Made by AI.`. Otherwise the drawn picture: `{ painted: false, type: "image/svg+xml", svg, alt, view, why }`, `why` being `unchanged`, `off`, `budget`, `unqualified`, `failed` (the painter or reader failed or refused), `unmarked`, `mismatch`, `cant-tell` or `timeout`. A painting gets 90 s for its calls (`PAINT_DEADLINE_MS`; decision: one image call and its readings take well under a minute, and a look is a pause in play), and then gives way.

Each painting that passed or failed its check is counted for the owner per world and painter model; one that made no call (off, budget) or was dropped is not.

### Kept for its moment

A painting that passed is kept in the owner's kept store as `paintings/<moment>` (`groveShelf`), the moment being the SHA-256 of the pass's world and holder, the game, guest and turn, the facts and the look file (its style and pieces). Asking again for that moment returns it with no call. Failed paintings are not kept. The owner can expire the prefix with a bucket rule.

### One picture a turn

One painting is under way per pass holder: a newer request drops the older, whose calls are cancelled and which answers `409 { error: "superseded" }`; a caller that goes drops its painting too. The client's `turn(answer, before, asked)` hands back the answer at once, asks `/paintings`, and asks `/pictures` for the drawn picture when no painting comes within 100 s (`MEDIA_DESK_PAINTING_WAIT_MS`); a later turn drops a painting not yet come, and that turn's picture is then `null`, so a turn gets one picture, never two.

### Comic strips

After days away, the client's `strip(panels, { awayMs, before? })` asks `/strips` for up to six panels (`MAX_PANELS`, from issue 1947), each one of the player's own answers. It asks only after two days away (`MEDIA_DESK_STRIP_AWAY_MS`; decision: "days away"). The desk takes only answers of one game and guest with rising turns, so a strip shows only what the game told this player. A panel marks something new only when the strip, `before` included, holds every turn from turn 0 up to it and none of those showed it; a strip that starts later marks nothing new. Each panel is its own moment: its record, its drawn picture, its facts and its check, exactly as a painting; a panel that fails is its drawn picture, and a dark panel is the dark picture.

It works the same for every kind of private [game](../../../docs/world-and-play.md#game), played alone or with others, because it reads only the answer the game gave this visitor.

### Why strips

"Show me why" (issue 1801) draws the chain of causes behind something the player perceived as one picture of three to six captioned panels (`src/picture/why-strip.ts`). The game gives the chain ([`GET /why?chain=ID`](../../../docs/protocols/private-games/requests.md)), and the client SDK's `whyPanels` turns it into panels in the chain's own words:

- One panel for each step, the latest six of a longer chain. In a chain of one or two steps each change is told as its act and then its outcome, and a single change alone begins with how the thing was.
- A step the player did not perceive is a mystery panel, captioned "Something happened that you didn't see." The game sends nothing else of it, so neither the desk nor the painter knows it. Being told of it changes nothing; a player who saw it has it in their chain.
- A thing nothing happened to has fewer than three panels and no strip (`why: "short"`).

`POST /why-strips` takes `{ chain }` from the holder of a pass naming `comic_strip`. It runs the paintings' own steps (`src/picture/check.ts`): the reader first reads a fixed strip drawn by code, the painter gets the captions and each panel's named things and people as facts, the look file's style apart, and the strip's layout drawn by code with the look's pieces as references; the file must carry the AI mark. The reader answers `{ panels: [{ caption, mystery, pieces }] }`, and code passes it only when every panel is there in order with exactly its caption (line breaks aside), its mystery and its lettered pieces. It has the same 90 s, budget and counts as a painting. A caption is at most 200 characters (`MAX_CAPTION`; decision: a longer one can't be lettered legibly in one of six panels).

For a living visitor the runtime sends `chain: {world, visitor, moments}` instead. Each moment holds the perceived `caption` and optional `speaker`. They are in order of perception and imply no causal link. The same panel limits, checks, budget and pass-holder isolation apply.

The answer is `{ painted: true, madeBy: "ai", type, image, alt, captions }`, `alt` being `Made by AI. A comic strip of 3 panels. 1. … 2. … 3. …`, or the same chain in words, `{ painted: false, captions, why }`, `why` as for a painting. A strip that passed is kept in the kept store as `strips/<chain>`, the SHA-256 of the pass's world and holder, the game, guest and thing, the panels and the look file; asking again for that chain returns it with no call. A chain that has changed is another strip.

The client's `showWhy(chain)` hands back `captions` at once and `strip` as its own promise, which is `null` when no strip came, so the words are always there.

## Sounds

A returning player can hear how their world is in ten seconds (#1948). The clip comes from the same record as the [picture](#one-record), the visitor's own answers and nothing else, and from the look file's sounds. Assetgrove's library mixes it. The desk only chooses which sounds go in.

### The look file's sounds

`picture/look.json` may give `sounds`, a map from a fact to a sound file inside the directory (any format the library reads, such as WAV, MP3 or Ogg, up to 2 MiB). The facts are:

| Key | Stands for | Plays |
| --- | --- | --- |
| `light.daylight`, `light.lantern`, `light.dark` | the light, the time of day | the bed, from 0 s; exactly 10 s (±0.05 s) |
| `new` | anything new since the last look | an effect |
| `person.inhabitant`, `person.visitor` | someone with you | an effect |
| `thing:<id>` | that thing in view or carried (a world that shows weather in view, such as rain, gives it a sound this way) | an effect |

A look file with any sound gives all three beds, so every clip is ten seconds long. An effect is at most 2 s. The desk measures each file through the mixer when it starts and refuses a file that breaks these rules, or any other key. A world whose look file has no `sounds` sends none. The desk then never loads the library for sound, and `/sounds` answers `404 no-sounds`.

### The clip

`chooseSounds` (`src/picture/sounds.ts`) takes the bed for the record's light. It then takes up to four effects, starting at 1, 3, 5 and 7 s, in this order: anything new, inhabitants, other visitors, then things in view and carried, in the record's order. A fact without a sound in the look file is skipped, and so is any fact past the fourth effect. Each part is named for its fact in the alt text's words (`You are in Lighthouse hall, in daylight.`, `With you: Bo (visitor).`, `Here: Glass.`). The library's transcript gives each fact with when it plays. These are decisions: four two-second cues end by nine seconds, under the bed.

The same record and sounds always give the same bytes. A mix is bounded by 10 s (`MIX_DEADLINE_MS`), and at most 2 run at once (`MIXES_AT_ONCE`); another gets `429 busy`. The desk reuses up to two Node workers for turn sounds so measuring, mixing and MP3 encoding leave the request thread free to serve pictures. Radio has its own mixer with the same worker limit. Turn clips never queue. Radio plays and both forms of ambience reserve a slot before buying any sounds, speech or checks. Up to two more requests can wait in arrival order within their existing deadlines. This allows one more batch without an unbounded queue. Further requests take the usual failed or silent fallback without spending. Replays from the shelf need no slot. Cancellation stops the worker before releasing its slot. Mixing costs nothing, so it reserves nothing from the budget. Like a picture, it needs the world's pass naming `ambient_sound`, and the desk refuses it once the budget is spent.

### On a return, and when asked

The client SDK's `MediaDeskSounds` keeps the latest Settings read and sends its pass. `message(answer, before?, { asked? })` hands back the answer at once and remembers what it showed, as `MediaDeskPictures` does, so nothing seen before sounds as new. It asks for a clip only on a return or when `asked` is set, and on any other message no request is made. A return is the first message it sees, or the first after `returnAfterMs` without one (30 minutes by default, `MEDIA_DESK_RETURN_AFTER_MS`; decision: a coffee break is not a return, a meal is). The clip promise resolves `null`, and never rejects, when no clip is due, media is off, ambient sound is not allowed, the world sends no sound, the desk refuses or is down, or after `waitMs` (15 s by default; decision: a clip is about the visit, not the move just made). Where a page stays open, a downstream client may play the world's sound the whole time. In a chat, the clip comes only on a return and when asked.

## Radio play

With sound on, each [turn](../../../docs/world-and-play.md#words-with-no-special-meaning) a player plays can come back as a radio play as well as words (#1800): a narrator, each character in their own voice, and the sounds the player hears under them, each from its direction. The desk only chooses what goes in (`src/radio/`); Assetgrove's library speaks, checks and mixes. It is on with `making`, `speech` and `check` set, and a look file that gives `radio`.

### The look file's `radio`

| Field | Meaning |
| --- | --- |
| `narrator` | The narrator's voice. |
| `voices`, optional | A character's voice by the name the answer gives them. |
| `inhabitant`, `visitor` | The voice of any other character, and of another visitor. |
| `places`, optional | By the place's name: `ambience`, the key of its own sound, and `floor`, what its floor is made of. |
| `things`, optional | What each thing is made of, by its id. |
| `sounds`, optional | The sound key of each standing sound, by the words it is heard as (`heard[].sound`). |
| `acts`, optional | Sound keys by act then thing handle, for example `{"pickup":{"stone":"scrape"},"light":{"lamp":"strike"},"extinguish":{"lamp":"hiss"},"put":{"stone":"clink"}}`. Putting on and in both use `put`. |
| `ways`, optional | Sound keys by exit, for example `{"climb":"rungs"}`. The sound replaces footsteps. |

On arrival in shared space, the narrator reads the place and names the people and things in the look, including local creations and what holds each contained thing. The picture can show a known way without naming its destination.

The desk uses only the successful act on this answer. In shared space pass `command: { action, result }` on the SDK's `WorldTurn` for a move, pickup, put, drop, light change or fastening change. As on the play tools, only a committed act in this space counts. A light needs `lightChanged`, a fastening needs `fastened`, `open` or `forced`. Things in or on containers never count as falls. A drop uses the visible thing and the place's floor. An unmapped act adds no request. A move involving darkness uses plain footsteps unless its known way has a sound. Darkness selects no place sound or floor.

A voice is one of two forms:

- a style, one of `alloy`, `echo`, `fable`, `onyx`, `nova` and `shimmer` (`VOICE_STYLES`): the stock voices Assetgrove binds to `openai/tts-1` on the Vercel gateway;
- a stock voice by its model, `{ "model", "voice", "delivery"?, "dark"?, "stopped"? }`. The models and their voices (`STOCK_VOICES`, `src/radio/voices.ts`) are `google/gemini-3.8-flash-tts` with `Charon`, `Kore`, `Puck` and `Zephyr`, which takes a delivery, and `openai/tts-1` with the six styles, which takes none.

On a line telling a standing sound stopping, the narrator can add `stopped` after the ordinary and dark deliveries. Each part allows 500 characters and together with comma separators they must fit the speech model’s 1,024 characters.

`delivery` says in plain words how the voice speaks, and `dark` what a line spoken in the dark adds to it, each up to 500 characters:

```json
"narrator": {
  "model": "google/gemini-3.8-flash-tts",
  "voice": "Charon",
  "delivery": "a weathered storyteller by a fire, low and dry",
  "dark": "quiet and close, unhurried, slightly wary"
}
```

In the dark that narrator speaks as "a weathered storyteller by a fire, low and dry, quiet and close, unhurried, slightly wary"; without `delivery`, `dark` stands alone. A turn is in the dark when its answer's `light` is `dark`, or, in the shared space, when its look is [the one of a dark place](../../../docs/protocols/visitor-anchors.md). A `delivery` or `dark` for a model that takes none refuses the file and says so. So does anything else, a sample, a clone or another name included. The library takes no sample and the desk names no other voice, so no voice is anyone's own. Every voice speaks at normal speed. Keys and materials are lowercase words of letters, digits and `. : _ -`.

### The script

`readTurn` (`src/radio/turn.ts`) takes a turn's own words in order, and `scriptOf` (`src/radio/script.ts`) gives each its voice. From a private game's answer: first each sound change others' actions made the visitor hear (`heardSince`) that the answer before did not have, by position; then a refusal's reason alone; else the place's description when the visitor arrives or looks first, the observation, each speech line, each sound change (`changes`, by position) and the test of skill's words. From a turn in the world's [shared space](#the-shared-space): the place's description when it is new to them, then the turn's `lines`. The play tools keep cause notes and identifiers in the written answer. A visitor without hearing gets narration without effects or ambience. The narrator says all but speech. The answer returns every line as `words`, and the clip says each of them and nothing else. Words over 300 characters are spoken as several lines, broken between sentences where they can be, because the check takes 30 seconds at most (`MAX_LINE_CHARS`; decision there). A line with a delivery, which may be slow, is at most 200 (`MAX_DELIVERED_CHARS`). The library speaks at most 32 lines in a call, so `Maker.speak` splits the script into calls of eight, sixteen at once (`src/radio/at-once.ts`; decision there), and each goes on from where the one before ends. The lines are reserved from the budget together, before the first call.

### The sounds

`wantsOf` (`src/radio/play.ts`) takes, from the turn alone:

- the place's own sound (`places.<name>.ambience`), under everything;
- each standing sound the answer's `heard` names, placed by its direction phrase (such as “from below”) or, failing that, its exit name. North is in front, south behind, up above and down below. East is right, west left and diagonals halfway to the side with the corresponding front or back cue. Unknown bearings stay centered. The transcript keeps the phrase or adds the bearing in words. Assetgrove mixes at 1 m locally plus 1 m per way out on the listener’s hearing route. When all parts are distant, the master level retains the nearest part’s attenuation. Two sources described alike are told apart by their exits; alike from one side, they are one sound until the last of them stops;
- when each is heard, from the turn's changes in order, read back from what is heard now: it plays until each line that tells it stopping and from each line that tells it starting, also when the visitor moved that turn or it changed several times between two looks. Where the changes from one side don't add up, the visitor or the source moved between them, and the sound is followed as one from where it is heard now. One no longer heard, with no line telling when it went, is left out from its last start on;
- footsteps on the floor when the visitor arrives from another place (not when a light lit or put out only changes a dark place's name), a door when a fastening in view changed, and, for each thing put down, `drop.<material>.<floor>`: fewer of it are carried than before, and it lies on the floor only now. A thing put in or on another did not fall, and has none. A group's things share one handle, so one put down beside another of its group can't be told from the one already there, and has none either.

A place with no sound of its own where nothing is heard is silent. Footsteps, a door and a drop sound first, and the first line comes 0.3 s after the longest of them (0.3 s alone without them), and the place keeps sounding a second after the last line. These are decisions.

### The ready-made set

Common sounds come from a set made by code when the desk starts (`readySet`, `src/radio/set.ts`), the same bytes every time: `wind`, `water`, `door`, `footsteps`, `footsteps.stone`, `footsteps.wood`, and `drop.<material>.<floor>` for `wood`, `metal`, `glass`, `stone` and `cloth` on `stone` and `wood`. The owner replaces it with `MEDIA_DESK_SOUND_SET`, a directory whose `set.json` maps each key to a file inside it (any format the library reads, up to 4 MiB). A sound the set lacks is made once through `Desk.make` (`sound-effect` or `ambience`, from its words) and kept in the owner's kept store as `sounds/<digest>` of its key and kind, so it is never made again.

### The check

Every spoken line is heard back by `checkSpeech` against its words, on the same `AI_GATEWAY_API_KEY` as the speech. It checks an English WAV of up to 30 seconds and 32 MiB, and costs $0.000256 and $0.0000096 for each second started. A line it can't check stops the play too (`why: "failed"`). A line heard as other words, or not clearly, stops the play: nothing is sent and the answer is `{ sent: false, why: "check", words }`. The words stand alone.

### The live line

`CLOCKGROVE_MODEL_LIVE=1 pnpm --filter @clockgrove/media-desk exec vitest run test/radio-voices.journey.test.ts -t live:` speaks one line as `Charon` with a delivery through the real gateway, on `AI_GATEWAY_API_KEY`, and passes when the line passes its check. It is off without `CLOCKGROVE_MODEL_LIVE=1`, and fails without the key. Every other test runs offline.

### The answer

`POST /radio` takes `{ answer, before? }`, or `{ world, before? }` for the shared space, with a media pass naming `voice`, checked with the budget before the body is read. A play that was sent: `{ sent: true, madeBy: "ai", label: "Made by AI.", source, type, audio, transcript, words }`, `source` the mix's IPTC digital source type, `transcript` each sound by `name` and each line by `speaker` and `words`, with when it plays, after the label. Otherwise `{ sent: false, why, words }`, `why` being `off`, `budget` (also when another line's check failed), `failed`, `check`, `timeout` or `quiet` (nothing to say or hear). A play gets 180 s (`RADIO_DEADLINE_MS`; decision: a usual turn takes well under a minute, one of over a hundred lines takes the desk about that long by itself and its models as long again).

A shared turn with `defer: true` can return HTTP 202 and `{ clip }` while it renders. POST `{ clip }` to the same route with a current voice pass from the same world and holder for its status or result. The desk retains up to 64 names for six minutes, lost on restart. A standing sound alone makes a play. Place ambience alone stays quiet.

A sent play is kept in the owner's kept store as `radio/<moment>`, the moment being the SHA-256 of the pass's world and holder, the game, guest and turn (or the shared space's record of the turn), the script, the sounds and the look file's `radio`. Asking again, or replaying, returns it with no call. A changed voice or delivery is a new moment, so its play is made anew.

`POST /ambience` takes the same body with a pass naming `ambient_sound` and answers the place's sound alone for ten seconds: `{ silent: false, madeBy?, type, audio, transcript }`, `madeBy: "ai"` and the label first when a sound in it was made, or `{ silent: true, why? }`, `why: "budget"` when the budget can't cover a sound the set lacks.

It works the same for every kind of private game, played alone or with others, because it reads only the answers the game gave this visitor.

### The shared space

A visitor of the world's shared space, a guest or signed in, hears their turns too. The client SDK's `worldTurn({ look, told?, perceived?, command? }, before?)` makes the record of a turn (`worldTurnRecord`) from the world's own reads: `WorldClient.readVisitorLook`, and what they perceived, which is `WorldClient.readGuestPerceptions` for a guest and `worldPerceptions(frames, nameOf)` of the scene feed's perceptions for a signed-in visitor. `told` is why the world refused their command, or a ruling's words. The record is `{ place: { id, name, description }, things: [{ id, name, contained? }], carried, heard, performed?, withoutHearing?, lines: [{ text, speaker?, change?: { kind, sound?, exit? } }] }` and nothing else of the reads. A look lists every sound change the visitor ever heard, so the record keeps only this turn's: those its perceptions tell, where they tell them (a guest's by its event, a scene feed's hearing frame by its words), and then those the look before lacked. An emote is told by the narrator with its author's name. `worldPlace(turn)` asks for the place's sound. A guest's token grants no media, so a world's owner grants guests `voice` and `ambient_sound` in the pack's [`guestMedia`](../../../packages/world-pack-sdk/docs/visitor-policy/guests.md); without it the Settings read refuses them and nothing is asked for.

### Sound on, and the budget

The client SDK's `MediaDeskRadio` is off until the player turns sound on (`sound(true)`). `turn(answer, before?)` hands back the answer at once and the play as its own promise; `place(answer, before?)` asks for the place's sound. The play resolves `null`, never rejecting, when sound is off, `voice` is not allowed, a line failed its check, or the desk is down or slower than `waitMs` (190 s; decision: the desk's 180 s and ten more). When the owner's budget is spent (the Settings read, `402`, or `why: "budget"`) the play and the place's sound both resolve `{ told }`, the Settings read's sentence for a spent budget, and play goes on in words.

## A witness's memory

With sound on, call `MediaDeskRadio.memory(source)` for a reply source with a memory,
or `review(character, from, until)` for one character in an ended game's released knowledge.
The interval starts at `from` and excludes `until`, in simulation milliseconds. The client
keeps the attributed transcript even if the desk is off or over budget.

A shared-space pass allowing ambient sound admits `POST /ambience` with
`{memory: {witness, lengthMs, sounds}}`. Each cue starts at `at` milliseconds into
the clip. Request at most a minute and sixteen sounds at once. The desk mixes
anonymous effects from the listener's bearings and distances. The world's sound
shelf keeps one generated effect per sound kind. The desk mixes each request
without storing the clip or transcript. It cannot look up a character or an event.
