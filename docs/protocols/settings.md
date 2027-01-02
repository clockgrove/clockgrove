# Settings reads

All reads are POST, version 1, with the four scope IDs and a verified bearer. Foreign tenant, world, timeline and space refuse. Reads change no preferences.

| Route | Additional fields | Authority | Answer |
| --- | --- | --- | --- |
| /v1/runtime/settings | presents, forms (both optional) | runtime:world-observe | effective privacyCeiling, safety, media, forms and bringing |
| /v1/runtime/settings/consent | actorId, sessionId | runtime:world-observe, conversation privacy, persona and own participating session | consent, null when unconfigured |
| /v1/runtime/settings/mute | actorId, sessionId (null for actor-wide) | runtime:actor-govern, private_cognition and current exact-scope membership | effective muted boolean |

Responses repeat version, scope and target fields. Consent has enabled, timezone, quietHours, budgetLimit, reservedUnits and version, as in [channels](channels.md). Mute includes actor-wide and inherited wake-session mutes, preserving [operator mute](context-assembly.md#operator-mute) target validation. Missing actor/session answers 404; insufficient authority 403; unavailable storage 503. No consent defaults or mutation metadata are fabricated.

Safety contains rules (enabled names, or invalid) and freeText: status allowed, invalid, or refused with rule and claim. The current rule is adults-only-free-text-chat and claim ageVerified. This reports Say/Talk's gate without raw token facts.

Media maps each kind (picture, ambient_sound, voice, comic_strip, gazette, video) to `{ "allowed": true }` or `{ "allowed": false, "reason" }`, the reason naming the first of three gates that fails, in this order:

| Reason | Gate | Sentence for the player (`MEDIA_REFUSAL_SENTENCES`) |
| --- | --- | --- |
| world_disallows | the installed pack's visitor policy `allowedMedia` omits the kind (no list allows none) | This world doesn't offer this kind of media, so it comes to you in words. |
| not_granted | the caller's token does not grant it, through the `media` fact that the world's [trusted issuers](../runbooks/runtime.md#trusted-token-issuers) map like ageVerified; a shared-space [guest's](../world-and-play.md#player) token carries none, so theirs is the pack's [`guestMedia`](../../packages/world-pack-sdk/docs/visitor-policy/guests.md); a grant never widens the world's list | Your game hasn't given you this kind of media yet, so it comes to you in words. |
| client_cannot | the caller's app cannot present it | Your app can't show this kind of media, so it comes to you in words. Open the world in an app that can, and it shows there. |

The request's optional `presents` says what the caller's app can present: `pictures`, `sound`, `both` or `text`; an app that says nothing gets `text`. picture, comic_strip and gazette need pictures, ambient_sound and voice need sound, and video needs both. `presents` is read per request and never stored or echoed, so a visitor who moves to an app that can show more sees it on that app's next read, with no restart. Settings report permissions. Ask the world's turn route for `available` to discover configured forms. The world checks its budget when a player requests paid work.

The request's optional `forms` lists the other forms the caller's app does well, each at most once: `choices` (it presents choices) and `descriptions` (it takes a description with a picture). The answer's `forms` repeats the ones named, and is absent when the app named none, which gets text as before. Like `presents`, it is read per request and never stored. Forms change no media gate: `descriptions` alone does not say the app shows pictures. Every picture comes with its description. The answers in words are the same whatever an app says, and carry every fact. `presents` and `forms` are all the read takes about an app: any other value or field, such as an app's name, is refused with 400.

Bringing is present only when the installed pack's visitor policy declares `bringing`, so a pack that says nothing reads as before. It has level (off, words or full), search (room or world), photograph `{ becomes, needsLight, perVisitor, worldTotal }` and recording `{ becomes, needsPlayer, perVisitor, worldTotal }` (both absent at off), filters `{ violence, hate, badLanguage }` (badLanguage a word list, or null when off) and checks: the fixed sexual_minors and personal_details, then each filter that is on. Level and limits are the lower of the pack's and the deployment's cap: the world owner's optional `"bringing": { "level": "words", "photograph": { "perVisitor": 2 } }` in `deploy/environments/<name>.json` (`level`, and `perVisitor` and `worldTotal` per kind; no search or filters), published as `BRING_MEDIA`; a cap never raises them, and an unreadable cap reports level off. Search and filters come from the pack alone, and no request field changes them. Each read computes bringing from the installed pack and the cap; nothing is stored.

The SDK exports decodeSettingsView, decodeDeliveryConsentView and decodeActorMuteReadView, with WorldClient.readSettings (whose scope may carry `presents` and `forms`), readDeliveryConsent and readActorMute. Text commands: settings; settings consent <actorId> <sessionId>; settings mute <actorId> [sessionId]. Identifiers may be JSON strings to preserve whitespace and escapes. Refusals print without ending input.

## Turn media

Players use the world's address and their play credential. Ask for `turnMedia: "available"` on the [turn route](player-media.md#pictures) or in a look over `/mcp`. The result accounts for the world's settings and the player's grants. Private worlds have the same choices.

For drawings, run `WORLD_MEDIA='{}' pnpm dev:world` or set `"mediaFactory": {"maxInstances": 1}` in the world's `deploy/environments/<environment>.json`. Omit the setting to turn generation off. Local play runs one `clockgrove-media` process per job. The packaged CLI fetches its matching factory when you enable media.

For paid media, use this example as the value of `mediaFactory`. Review all prices before enabling it. Amounts are millionths of a US dollar. Supply `VERCEL_AI_GATEWAY_API_KEY` as an environment secret declared for `runtime/model-gateway`. In the reusable GitHub deploy workflow pass it as `AI_GATEWAY_API_KEY`. Locally save the same JSON without `maxInstances` in [a style file](../../packages/world-toolchain/docs/distribution.md#pictures-in-the-worlds-style), set the key and pass `--media-file style.json` and `--spend-cap` in dollars for the session.

```json
{
  "maxInstances": 2,
  "paid": {
    "allowanceMicrousd": 2000000,
    "limitMicrousd": 600000,
    "making": {
      "painter": {"model": "openai/gpt-image-2.6-sunburst", "maxMicrousd": 300000},
      "reader": {"maxMicrousd": 30000},
      "sound": {"model": "elevenlabs/eleven-text-to-sound-v3", "maxMicrousd": 20000},
      "speech": {"maxMicrousd": 15000},
      "check": {"maxMicrousd": 20000}
    }
  }
}
```

To paint faster, try adding `"quality": "medium", "complexity": "low"` beside `model` in `mediaFactory.paid.making.painter`. Use the same `paid.making.painter` in local `WORLD_MEDIA` and the file passed to `clockgrove media scenes --media-file`. Each setting is optional on the Vercel gateway.

- `quality` controls rendering detail on OpenAI GPT Image 2.5 and 2.6 (flare or sunburst). Choose `low`, `medium`, `high`, `xhigh`, `max` or `auto`. Lower detail can save time and money but blur small objects or lettering. For a scene with all 16 references, set `painter.maxMicrousd` to at least 345,000 for `xhigh` or 480,000 for `max` and `auto`. These minimums include room for the extra output tokens. Allow for both reader calls in the job limit too.
- `complexity` controls how much planning GPT Image 2.6 (flare or sunburst) does. Choose `low`, `medium` or `high`. Less planning can shorten the wait but make crowded scenes harder to arrange correctly.

Leave both out for the usual request. Inspect representative pictures, especially signs and crowded rooms, before choosing lower settings. Changing either setting gives the scene a new key. Repaint shipped scenes with the settings you deploy.

For sound and speech without live paintings, omit both `painter` and `reader`. Keep the same key and spending limits and use this value for `mediaFactory.paid.making`.

```json
{
  "sound": {"model": "elevenlabs/eleven-text-to-sound-v3", "maxMicrousd": 20000},
  "speech": {"maxMicrousd": 15000},
  "check": {"maxMicrousd": 20000}
}
```

The world still serves matching paintings shipped with it. When a requested painting or comic strip would need a painter, the world draws the scene for free.

The caps are reservations. A painting usually bills about $0.12. At the default high quality the example painter reserves about 77,000 µUSD plus 13,200 for each piece it shows, up to 15. The default reader needs at least 25,825 µUSD per call. For the first painting, allow two reads, one to qualify the reader and one to check the painting. Here the 300,000 µUSD painter cap and two 30,000 µUSD reads need 360,000 µUSD together.

The factory asks the voice for one line per request. At January 2027 prices, 15,000 µUSD covers 30 seconds at 450 µUSD per second plus 900 text tokens at 1 µUSD each. The job limit covers seventeen readings and checks at their full caps (595,000 µUSD). Up to sixteen readings run together, then up to sixteen checks. A play retries each mismatched or unclear line once and sends nothing unless every line passes.

Add the contents of the author's `picture/look.json` as `look` and map its relative paths to base64 in `files` beside `paid`. Clips use `look.sounds` and cost nothing. Radio uses `look.radio` and the speech and check limits together. See the [factory examples](../../apps/media-factory/docs/commands.md). The world reserves the job limit against its allowance, settles the bill and keeps the verified result. A lost bill costs the full limit. Ask again for the same moment to collect a finished result.

To use your recordings, put the contents of `sounds/set.json` in `set` beside `look` in `mediaFactory` or local `WORLD_MEDIA`. For example, if a place in `look.radio.places` has `"ambience": "quiet-hut"`, add `"set": {"quiet-hut": "hut.wav"}` and put the base64 recording under `hut.wav` in the same `files` map as the picture assets. Planning and local startup reject missing files. The set replaces the ready-made sounds for clips, radio plays, ambience and memories. Omit it to keep the ready-made set. Supplied sounds cost nothing to generate. Free clips skip missing recordings and fall back to the light bed for missing ambience. Paid plays can still generate missing sounds.

On Cloudflare the deploy token needs Containers Edit. Check the cap with `pnpm world:deploy --world <dir> --environment <name> --plan`. The world Worker starts a private container on demand and stops it after five quiet minutes. The world's assets bucket holds the look, set and files by digest so a rollback can use the same inputs. Player uploads have [separate consent and settings](player-media.md#sending-a-file).
