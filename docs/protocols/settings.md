# Settings reads

All reads are POST, version 1, with the four scope IDs and a verified bearer. Foreign tenant, world, timeline and space refuse. Reads change no preferences.

| Route | Additional fields | Authority | Answer |
| --- | --- | --- | --- |
| /v1/runtime/settings | none | runtime:world-observe | effective privacyCeiling, safety, media and bringing |
| /v1/runtime/settings/consent | actorId, sessionId | runtime:world-observe, conversation privacy, persona and own participating session | consent, null when unconfigured |
| /v1/runtime/settings/mute | actorId, sessionId (null for actor-wide) | runtime:actor-govern, private_cognition and current exact-scope membership | effective muted boolean |

Responses repeat version, scope and target fields. Consent has enabled, timezone, quietHours, budgetLimit, reservedUnits and version, as in [channels](channels.md). Mute includes actor-wide and inherited wake-session mutes, preserving [operator mute](context-assembly.md#operator-mute) target validation. Missing actor/session answers 404; insufficient authority 403; unavailable storage 503. No consent defaults or mutation metadata are fabricated.

Safety contains rules (enabled names, or invalid) and freeText: status allowed, invalid, or refused with rule and claim. The current rule is adults-only-free-text-chat and claim ageVerified. This reports Say/Talk's gate without raw token facts.

Media maps each kind (picture, ambient_sound, voice, comic_strip, gazette, video) to `{ "allowed": true }` or `{ "allowed": false, "reason": "world_disallows" | "not_granted" }`. world_disallows: the installed pack's visitor policy `allowedMedia` omits the kind (no list allows none). not_granted: the caller's token does not grant it, through the `media` fact that the world's [trusted issuers](../runbooks/runtime.md#trusted-token-issuers) map like ageVerified. A grant never widens the world's list. Each read computes media from the installed pack and the token, with no model call and nothing recorded, so a changed pack or token shows on the next read. The engine holds no media.

Bringing is present only when the installed pack's visitor policy declares `bringing`, so a pack that says nothing reads as before. It has level (off, words or full), search (room or world), photograph `{ becomes, needsLight, perVisitor, worldTotal }` and recording `{ becomes, needsPlayer, perVisitor, worldTotal }` (both absent at off), filters `{ violence, hate, badLanguage }` (badLanguage a word list, or null when off) and checks: the fixed sexual_minors and personal_details, then each filter that is on. Level and limits are the lower of the pack's and the deployment's cap: the world owner's optional `"bringing": { "level": "words", "photograph": { "perVisitor": 2 } }` in `deploy/environments/<name>.json` (`level`, and `perVisitor` and `worldTotal` per kind; no search or filters), published as `BRING_MEDIA`; a cap never raises them, and an unreadable cap reports level off. Search and filters come from the pack alone, and no request field changes them. Each read computes bringing from the installed pack and the cap; nothing is stored.

The SDK exports decodeSettingsView, decodeDeliveryConsentView and decodeActorMuteReadView, with WorldClient.readSettings, readDeliveryConsent and readActorMute. Text commands: settings; settings consent <actorId> <sessionId>; settings mute <actorId> [sessionId]. Identifiers may be JSON strings to preserve whitespace and escapes. Refusals print without ending input.
