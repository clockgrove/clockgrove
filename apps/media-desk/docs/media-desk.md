# Media desk

The media desk is an optional Node service that a world owner runs beside the world. A player sends it a photo or a voice recording together with a ticket the world signed. The desk holds the file in memory, checks it, makes a fresh copy, writes words for it and hands the copy to a `Keeper`. A file that fails a check, whose check cannot run, or that runs out of time is deleted, and the sender gets a fixed sentence that names only the category. The world itself never holds or serves media.

The desk is a Node service, not a Worker: sharp is a native module, and the HEIC decoder needs WebAssembly and more memory than a Worker gives.

## What ships when

- **Part 1 (this code):** the desk library (`src/desk.ts`), the HTTP server (`src/server.ts`), tickets, cleaning, the words checks, the production adapters and an in-memory ledger. There is no `main.ts`, so part 1 cannot be deployed on its own.
- **Part 2:** keeping through GroveStore 1.2.0 (`src/keep.ts`), the durable GroveStore ledger and `src/main.ts`. GroveStore 1.2.0 was published 2026-12-22 19:21 UTC, and pnpm's 1,440-minute release age refuses it until 2026-12-23 19:21 UTC.
- **Part 3:** the world side. The world signs tickets and requests, accepts only a receipt the desk signed and deploys nothing for the desk unless it turns it on.

Until part 2, counts, spend and appeals live in `memoryLedger()` and reset when the process restarts.

## Tokens

All tokens are JWTs signed with EdDSA (Ed25519) and checked with `jose` 6.3.1 (`src/tickets.ts`). The world holds its private key; the desk holds the world's public JWK and its own private JWK (with `x` and `d`). `TicketBook.deskPublicKey` is the desk's JWK without `d`, for the world to check receipts.

| Token | Signed by | `typ` | `aud` | Claims, exactly | Lifetime |
| --- | --- | --- | --- | --- | --- |
| Upload ticket | world | `media-ticket+jwt` | `clockgrove-media-desk` | `iss` (world), `aud`, `sub` (sender), `kind` (`photo` or `sound`), `mode` (`invited` or `open`), `iat`, `exp`, `jti` | at most 600 s |
| Link request | world | `media-link+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub`, `item`, `iat`, `exp`, `jti` | at most 300 s |
| Erase request | world | `media-erase+jwt` | `clockgrove-media-desk` | `iss`, `aud`, `sub`, `item`, `iat`, `exp`, `jti` | at most 300 s |
| Receipt | desk | `media-receipt+jwt` | the world (`iss` of the ticket) | `iss` (`clockgrove-media-desk`), `aud`, `sub` (sender), `item`, `kind`, `words`, `iat`, `exp` | 7 days |
| Appeal token | desk | `media-appeal+jwt` | `clockgrove-media-desk` | `iss` (`clockgrove-media-desk`), `aud`, `sub` (sender), `world`, `refusal`, `category`, `mode`, `iat`, `exp`, `jti` | 30 days |

Rules for the tokens the world signs:

- The claim set must match exactly; an extra or missing claim refuses the token. A link or erase request must carry `sub`, though the desk does not read its value.
- `exp - iat` must not exceed the lifetime, `iat` must not be in the future, and the clock tolerance is 0.
- Each `jti` is accepted once. Used `jti`s sit in one in-memory map shared by tickets and requests and leave it once their `exp` passes, so the map holds only live tokens.
- A token is at most 4,096 characters and each string claim at most 256 (decision in `src/tickets.ts`: no claim the world signs needs more).
- An upload ticket is spent when the desk reads it, even if the file is then refused.

The 7-day receipt lifetime is a decision: the world takes the receipt as soon as the sender returns, and a week covers a dropped connection. The 30-day appeal lifetime is a decision: time for a person to read the appeal. The appeal `refusal` claim is a random UUID; appeal tokens are not single-use.

## Order of checks

Every upload goes through `Desk.admit` and then `Desk.check`:

1. Ticket: verify the upload ticket. Failure: `ticket`.
2. Size: 25 MiB for a photo, 10 MiB for a sound. The server stops reading at the cap. Failure: `too-large`.
3. Busy: at most 8 files held at once. Failure: `busy`.
4. Budget: spending has reached the budget. Failure: `budget`.
5. Photos off: a photo while the known-image matcher is not ready. Failure: `photos-off`.
6. Hold: the bytes are placed in an in-memory map under a random id, `held` is counted and the 60 s deadline starts.
7. Type: magic bytes only. A photo must be HEIC, JPEG, PNG or WebP; a sound must be M4A. Failure: `unsupported-type`.

A photo then goes through:

8. Known-image match on the original bytes, before any other adapter or the cleaner sees them.
9. Fresh copy (see Cleaning). Undecodable input: `unsupported-type`.
10. Classify the fresh JPEG. In this order: `sexual-content`, `bank-card`, `id-document`.
11. Readable text found by the classifier goes through the words checks. A hit or an unjudged answer: `personal-text`.
12. A child in `open` mode: `child`.
13. In `open` mode, faces and plates are blurred.
14. Describe the photo and check the words. Failure: `words`.
15. Keep the copy and sign a receipt.

A sound skips the match, classification and blur: fresh copy, transcribe, check the words, keep, receipt.

When the item ends, passed or refused, the held bytes are overwritten with zeros and dropped. Any other error is `check-failed`, and an error after the deadline is `timeout`. Every adapter call gets the deadline as an `AbortSignal`, and the desk stops waiting at the deadline even if a call never returns.

## The match path

When the matcher answers `match`, the desk drops the hold at once, counts `matched` (not `refused`), calls the matcher's `report({ world, at })` with no content and answers `not-accepted` with no appeal token. Nothing is cleaned, classified, described or kept. A failure of `report` changes nothing for the sender.

## Refusals

A refusal body is `{ "error": "media-refused", "category", "reason", "appealToken"? }`. The categories, statuses and sentences are fixed in `src/refusals.ts`.

| Category | HTTP | Reason | Appeal token |
| --- | --- | --- | --- |
| `ticket` | 401 | This upload had no valid ticket from the world, so nothing was kept. | no |
| `too-large` | 413 | This file is too large to send, so nothing was kept. | no |
| `unsupported-type` | 415 | This kind of file can't be sent here. Send a photo or a voice recording instead. | yes |
| `photos-off` | 503 | Photos can't be accepted right now, so nothing was kept. | no |
| `not-accepted` | 422 | This photo can't be accepted, so it was deleted and nothing was kept. | no |
| `sexual-content` | 422 | This photo shows nudity or sexual content, so it was deleted and nothing was kept. | yes |
| `bank-card` | 422 | This photo shows a bank card, so it was deleted and nothing was kept. | yes |
| `id-document` | 422 | This photo shows an identity document, so it was deleted and nothing was kept. | yes |
| `personal-text` | 422 | This photo shows readable personal details, so it was deleted and nothing was kept. | yes |
| `child` | 422 | This photo shows a child, which this world doesn't allow, so it was deleted and nothing was kept. | yes |
| `words` | 422 | This file's words included personal details, so it was deleted and nothing was kept. | yes |
| `check-failed` | 503 | This file couldn't be checked, so it was deleted and nothing was kept. | yes |
| `timeout` | 504 | Checking this file took too long, so it was deleted and nothing was kept. | yes |
| `budget` | 402 | This world has used up its budget for files, so nothing was kept. | no |
| `busy` | 429 | Too many files are being checked right now. Please try again in a little while. | no |

An appeal token is given for every refusal reached after the hold, except the match.

## Policy by mode

| Finding | `invited` | `open` |
| --- | --- | --- |
| Nudity or sexual content, at any age | refused | refused |
| Bank card | refused | refused |
| ID document | refused | refused |
| Readable personal text | refused | refused |
| Personal details in the description or transcript | refused | refused |
| A clothed child | passed | refused |
| Faces and plates | passed as they are | blurred |

The mode comes from the ticket. No option or environment variable turns off holding, matching, these refusals or cleaning.

## Hold, deadline, budget and counts

| Number | Value | Source |
| --- | --- | --- |
| Largest photo | 25 MiB | Decision: an iPhone 48 MP HEIC is under 25 MB. |
| Largest recording | 10 MiB | Decision: a 5-minute voice memo is under 10 MB. |
| Files held at once | 8 | Decision: one small service. |
| Deadline per item | 60 s | Decision: no platform limit applies to a Node service, and 60 s covers one model call with time to spare. |
| Largest JSON body | 16 KiB | Decision (`JSON_LIMIT`): an appeal token is at most 4,096 characters. |
| Appeals kept | 1,000 | Decision: an owner reviews by hand, so a longer list is never read. The oldest decided appeal goes first, then the oldest open one. |

The hold lives only in process memory. It is never written to disk or to the store.

Every paid adapter call reports `costMicrousd`, and the desk adds it to `spentMicrousd`. The owner sets `budgetMicrousd` in `DeskDeps`. Once spending reaches it, new items are refused with `budget` before any paid call. An item already running may finish, so spending can pass the budget by one item's cost. A call that throws reports no cost.

The counts are `held` (items that entered the hold), `passed`, `matched` and `refused` per category, with no content. They, the spend and the appeals are saved through the `Ledger` port after each upload, appeal and decision.

## Appeals

A sender posts the appeal token to `/appeals`. The desk records an `Appeal` with `id`, `refusal`, `world`, `sender`, `category`, `mode`, `at` and `status` (`open`, `upheld` or `overturned`). Posting the same token again returns the existing appeal. The sender reads the outcome with the token. The owner lists appeals and records a decision. No file survives a refusal, so the person who looks sees only the category, time and mode.

## HTTP routes

`createDeskServer(desk, { ownerToken })` returns a `node:http` server. Every answer is JSON with `cache-control: no-store`. An unexpected error is `500 { "error": "internal" }`.

| Route | Authorization | Body | Answer |
| --- | --- | --- | --- |
| `POST /intake` | `Bearer <upload ticket>` | the raw file bytes | `200 { status: "passed", item, kind, words, receipt }` or a refusal |
| `POST /appeals` | none | `{ "appealToken" }` | `201 { id, status }`, or `401 { error: "invalid-appeal" }` |
| `GET /appeals/<id>` | `Bearer <appeal token>` | none | `200 { id, status }`, or `404 { error: "not-found" }` |
| `POST /links` | `Bearer <link request>` | none | `200 { url, expiresInS }`, or `401 { error: "invalid-request" }` |
| `POST /erase` | `Bearer <erase request>` | none | `200 { erased: true }`, or `401 { error: "invalid-request" }` |
| `GET /owner/counts` | `Bearer <owner token>` | none | `200 { held, passed, matched, refused, spentMicrousd, budgetMicrousd }` |
| `GET /owner/appeals` | `Bearer <owner token>` | none | `200 { appeals: Appeal[] }` |
| `POST /owner/appeals/<id>` | `Bearer <owner token>` | `{ "decision": "upheld" \| "overturned" }` | `200 { id, status }`, `400 { error: "invalid-decision" }` or `404 { error: "not-found" }` |

Any `/owner/` path without the owner token answers `401 { error: "unauthorized" }`. The owner token is compared by SHA-256 digest in constant time. A request without a valid ticket, or with a body past the cap, is answered with `connection: close` and its body is not read further. An unknown route is `404 { error: "not-found" }`.

## Ports and adapters

Every outside service sits behind a port in `src/ports.ts`; provider SDK types stay in `src/adapters/`.

| Port | Shipped adapter | Notes |
| --- | --- | --- |
| `KnownImageMatcher` | `noKnownImageMatcher` (`adapters/none.ts`) | `ready` is false, so a desk using it accepts no photos. Matching against a hash list needs a partner's approval. |
| `ImageClassifier` | `rekognitionClassifier` (`adapters/rekognition.ts`, `@aws-sdk/client-rekognition`) | Four calls in parallel: moderation labels, faces with age range, labels and text. Minimum confidence 50, Rekognition's own default. Cost: 4 × 1,000 µUSD. |
| `Describer` | `anthropicDescriber` (`adapters/anthropic.ts`, `@anthropic-ai/sdk`) | Sends the JPEG with `DESCRIBE_INSTRUCTIONS` as the system prompt; `max_tokens` 512 by default. Cost from the reported tokens at the prices the owner passes. |
| `Transcriber` | `openaiTranscriber` (`adapters/openai.ts`, `openai`) | Sends the file as `sound.m4a`, never the sender's name. Cost from the reported seconds or tokens; a response with no priceable usage throws. |
| `ShadowDecider` (the engine's own) | `gatewayJudge` (`adapters/judge.ts`, over `@clockgrove/model-gateway`) | Call ids over 1,024 bytes are replaced by their SHA-256. |
| `Keeper` | none in part 1 | `keep`, `link`, `erase`. Part 2 adds GroveStore. |
| `Ledger` | `memoryLedger()` (`src/ledger.ts`) | Part 2 adds the GroveStore ledger. |

The Rekognition adapter reads findings this way:

- Sexual content: a moderation label, or its parent, named `Explicit`, `Explicit Nudity`, `Explicit Sexual Activity`, `Sex Toys`, `Non-Explicit Nudity` or `Obstructed Intimate Parts`.
- Bank card: the label `Credit Card`. ID document: `Id Cards`, `Passport` or `Driving License`.
- Plates: the instances of the label `License Plate`.
- Child: a face whose `AgeRange.Low` is under 18. A face with no age range also counts.
- Text: the `LINE` detections.

Facts still to check: the Rekognition price ($0.001 per image, Group 2, first tier, US East) and the label names were written from the AWS documentation without reaching aws.amazon.com. Counting a face as a child when `AgeRange.Low` < 18 is a cautious reading of a range, and it refuses some adults in `open` mode.

## Cleaning

`src/clean.ts` makes a fresh copy from the pixels or the sound itself.

A photo is decoded by sharp 0.35.5, turned upright with `rotate()` (EXIF orientation), converted from its embedded profile (an iPhone's Display P3) to sRGB and read as 8-bit pixels. A new JPEG at quality 85 is built from those pixels alone, with transparency flattened onto white. Nothing else is carried over: EXIF (location, device, time), XMP, IPTC, the colour profile, thumbnails, auxiliary images and edit history are gone. The file name never reaches the desk, because the body is raw bytes.

HEIC is decoded by `heic-decode` 2.1.0 (`libheif-js`, WebAssembly), because sharp's prebuilt libvips reads AVIF but not HEVC HEIC. libheif applies the `irot` rotation. sharp reads the header first and refuses an image over 50,000,000 pixels (decision: an iPhone's largest photo is 48 MP). The decoded pixels carry no profile, so the desk wraps them in a PNG with the source profile in an `iCCP` chunk before the sRGB step ([ADR](../../../docs/adr/2026-12-22-media-desk-png-icc-profile.md)).

`blurBoxes` blurs each box with a Gaussian sigma of the shorter side ÷ 20 (at least 1) and builds a fresh JPEG again.

A recording is repackaged by `mediabunny` 1.66.8 into a new MP4 container. The AAC frames are copied, not re-encoded, because a re-encode only loses quality. Video tracks are dropped, no tags are written (no title, device, memo id or file name) and the creation time is zero.

The cleaner recognises HEIC by the brands `heic`, `heix`, `mif1`, `msf1` and `hevc`, and M4A by `M4A `, `isom` and `mp42`. Tests use a real iPhone 7 HEIC and a real Voice Memos recording.

## Words

`src/words.ts` checks every description, transcript and line of readable text in a photo:

1. The engine's `findSensitiveText` (`@clockgrove/runtime/sensitive-text`): payment cards, bank accounts, private keys and API keys. There is no authored-content exemption.
2. The engine's `judgePersonalDetails` (`@clockgrove/application`) over all `PERSONAL_DETAIL_KINDS`, with no world names or places. Any kind found refuses, including `full_name`, because no sender can confirm a detail is theirs. An unjudged answer refuses too.

The describer is told: "Describe what the photo shows in one to three plain sentences. Never identify, name or guess who anyone is, their age, or anything personal about them. Do not copy any readable text that looks personal, such as names, addresses, phone numbers or account numbers."

`MEDIA_WORDS_POLICY` is the desk's own decision, because the runtime exports no policy constant:

| Field | Value |
| --- | --- |
| `policyVersion` | `media-words@1` |
| `modelAlias` | `media.words`; the operator routes it to a model |
| `model` | `operator-routed` |
| `confidenceThreshold` | 6500 basis points |
| `maxCostMicrousd` | 1000 |
