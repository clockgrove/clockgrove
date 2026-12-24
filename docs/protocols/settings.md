# Settings reads

All reads are POST, version 1, with the four scope IDs and a verified bearer. Foreign tenant, world, timeline and space refuse. Reads change no preferences.

| Route | Additional fields | Authority | Answer |
| --- | --- | --- | --- |
| /v1/runtime/settings | presents, forms (both optional) | runtime:world-observe | effective privacyCeiling, safety, media, mediaPass, forms and bringing |
| /v1/runtime/settings/consent | actorId, sessionId | runtime:world-observe, conversation privacy, persona and own participating session | consent, null when unconfigured |
| /v1/runtime/settings/mute | actorId, sessionId (null for actor-wide) | runtime:actor-govern, private_cognition and current exact-scope membership | effective muted boolean |

Responses repeat version, scope and target fields. Consent has enabled, timezone, quietHours, budgetLimit, reservedUnits and version, as in [channels](channels.md). Mute includes actor-wide and inherited wake-session mutes, preserving [operator mute](context-assembly.md#operator-mute) target validation. Missing actor/session answers 404; insufficient authority 403; unavailable storage 503. No consent defaults or mutation metadata are fabricated.

Safety contains rules (enabled names, or invalid) and freeText: status allowed, invalid, or refused with rule and claim. The current rule is adults-only-free-text-chat and claim ageVerified. This reports Say/Talk's gate without raw token facts.

Media maps each kind (picture, ambient_sound, voice, comic_strip, gazette, video) to `{ "allowed": true }` or `{ "allowed": false, "reason" }`, the reason naming the first of four gates that fails, in this order:

| Reason | Gate | Sentence for the player (`MEDIA_REFUSAL_SENTENCES`) |
| --- | --- | --- |
| world_disallows | the installed pack's visitor policy `allowedMedia` omits the kind (no list allows none) | This world doesn't offer this kind of media, so it comes to you in words. |
| not_granted | the caller's token does not grant it, through the `media` fact that the world's [trusted issuers](../runbooks/runtime.md#trusted-token-issuers) map like ageVerified; a grant never widens the world's list | Your game hasn't given you this kind of media yet, so it comes to you in words. |
| client_cannot | the caller's app cannot present it | Your app can't show this kind of media, so it comes to you in words. Open the world in an app that can, and it shows there. |
| budget_spent | the owner's budget at the [media desk](media-desk.md#what-a-visitor-is-shown) is spent | This world has used up its media budget for now, so it comes to you in words. Try again later. |

The request's optional `presents` says what the caller's app can present: `pictures`, `sound`, `both` or `text`; an app that says nothing gets `text`. picture, comic_strip and gazette need pictures, ambient_sound and voice need sound, and video needs both. `presents` is read per request and never stored or echoed, so a visitor who moves to an app that can show more sees it on that app's next read, with no restart. The budget gate applies only while the world's media desk is on; the world asks the desk once per read, and only when some kind passes the first three gates. With the desk on and some kind allowed, the view carries `mediaPass`, the world's signed list of the allowed kinds, which the desk checks before it makes anything. Each read computes media from the installed pack, the token, `presents` and the desk's answer, with no model call and nothing recorded, so a changed pack, token or app shows on the next read. The engine holds no media.

The request's optional `forms` lists the other forms the caller's app does well, each at most once: `choices` (it presents choices) and `descriptions` (it takes a description with a picture). The answer's `forms` repeats the ones named, and is absent when the app named none, which gets text as before. Like `presents`, it is read per request and never stored. Forms change no media gate: `descriptions` alone does not say the app shows pictures. With `descriptions`, every picture the SDK's desk client hands the app has a description; one that came without is dropped and the words stand alone. The answers in words are the same whatever an app says, and carry every fact. `presents` and `forms` are all the read takes about an app: any other value or field, such as an app's name, is refused with 400.

Bringing is present only when the installed pack's visitor policy declares `bringing`, so a pack that says nothing reads as before. It has level (off, words or full), search (room or world), photograph `{ becomes, needsLight, perVisitor, worldTotal }` and recording `{ becomes, needsPlayer, perVisitor, worldTotal }` (both absent at off), filters `{ violence, hate, badLanguage }` (badLanguage a word list, or null when off) and checks: the fixed sexual_minors and personal_details, then each filter that is on. Level and limits are the lower of the pack's and the deployment's cap: the world owner's optional `"bringing": { "level": "words", "photograph": { "perVisitor": 2 } }` in `deploy/environments/<name>.json` (`level`, and `perVisitor` and `worldTotal` per kind; no search or filters), published as `BRING_MEDIA`; a cap never raises them, and an unreadable cap reports level off. Search and filters come from the pack alone, and no request field changes them. Each read computes bringing from the installed pack and the cap; nothing is stored.

The SDK exports decodeSettingsView, decodeDeliveryConsentView and decodeActorMuteReadView, with WorldClient.readSettings (whose scope may carry `presents` and `forms`), readDeliveryConsent and readActorMute. Text commands: settings; settings consent <actorId> <sessionId>; settings mute <actorId> [sessionId]. Identifiers may be JSON strings to preserve whitespace and escapes. Refusals print without ending input.
