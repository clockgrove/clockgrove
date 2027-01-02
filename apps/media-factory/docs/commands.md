# clockgrove-media commands

The npm package `@clockgrove/media-factory` provides the `clockgrove-media` executable. Its manifest records the engine commit in `clockgroveRevision`. For dependency licences see `THIRD_PARTY_NOTICES.txt` in the installed package.

Each invocation takes one UTF-8 JSON object on a single line ending in LF, then the original bytes for an upload. Close stdin. Read one JSON line and take the rest of stdout as bytes. A refusal has a header and exits zero. A command error has only stderr and a nonzero exit.

Diagnostics on stderr name the input field or the failed provider step. Free-form look keys use zero-based positions (pieces and sounds in sorted key order), and set.json entries use input order. A provider failure can still return a fallback or refusal. Use the exit status and stdout frame to determine the result.

The examples run from the checkout root after `pnpm install --frozen-lockfile` and use Bash and jq. With the npm package, set `media=clockgrove-media` and supply your own input. Supply a saved turn answer in `answer.json` or try the included fixture.

```bash
media=apps/media-factory/clockgrove-media
jq '.cave[0]' apps/media-factory/test/fixtures/painting/answers.json > answer.json
jq -cn --slurpfile a answer.json '{answer:$a[0],format:"png"}' | "$media" draw > result
head -n1 result
tail -n+2 result > room.png
```

Choose `png`, `jpeg` or `webp`. Add `before` and `seen` for changes. Substitute `panels` (one to six ordered answers) for `answer` for a strip. Multiple frames follow the header in order, split at each panel's byte `length`. Use `notebook` with an optional `revealed` string for the notebook board.

When a drawing uses a piece marked as AI-generated or an AI composite, its file carries the IPTC digital source type `compositeWithTrainedAlgorithmicMedia` in XMP. Its header (each panel for a strip) includes `madeBy: "ai"` and `digitalSourceType: "compositeWithTrainedAlgorithmicMedia"`. This includes bands, notebook boards and drawn fallbacks. Plain maps and drawings without marked pieces omit both fields.

For the inventory band, use `draw` with `layout: "band"` and an `answer`. Include the previous answer as `before` and the ids already shown as `seen` when known. The free job returns a PNG with the carried things, remaining light and changes since the last look. The header’s `alt` gives the same facts in words.

For a style or sounds, pass the parsed look.json as `look` and a `files` object mapping each relative asset name to base64. Omit both for the plain map. For example, in a directory containing the style, make an input fragment with

```bash
python3 - <<'PY' > style.json
import base64, json, pathlib
look = json.load(open('look.json'))
paths = list(look['pieces'].values()) + list(look.get('sounds', {}).values())
print(json.dumps(dict(look=look, files={p:base64.b64encode(pathlib.Path(p).read_bytes()).decode() for p in paths})))
PY
```

## Paid jobs

Set only the listed environment variables for each run. The caller supplies trusted policy, prices and a whole `limitMicrousd` in millionths of a US dollar. Reserve that limit outside the process. Charge the returned `spentMicrousd` or keep the reservation for `"unknown"` or a lost answer. An optional `limitCalls` is the most provider calls the command may make. A call past it is refused as `budget`. `calls` in the answer is how many it made, refused submissions included. Examples below use illustrative routes and prices. Check them before spending.

The optional `providerRefusal` header field records a Vercel AI Gateway submission refusal. For `credit` (402), add credit. For `key` (401 or 403), check the gateway key and permissions. For `rate` (429), try again later. Only the refused submission is free. Use `spentMicrousd` for the whole command. Keep this field private to the owner and maker.

Paint and paid sound use `AI_GATEWAY_API_KEY`. Supply `qualifiedReader` from a successful board check to reuse it for that reader and task. A rejected painting returns the drawing with `why`. Use `chain` for a why strip.

```bash
routes='{"limitMicrousd":600000,"making":{"painter":{"model":"openai/gpt-image-2.6-sunburst","maxMicrousd":300000},"reader":{"maxMicrousd":30000},"sound":{"model":"elevenlabs/eleven-text-to-sound-v3","maxMicrousd":20000},"speech":{"maxMicrousd":15000},"check":{"maxMicrousd":20000}}}'
jq -c --argjson r "$routes" '$r+{answer:.}' answer.json | "$media" paint > painting
jq -c --slurpfile a answer.json '.+{answer:$a[0],kind:"clip"}' style.json | "$media" sound > clip
jq -c --argjson r "$routes" --slurpfile a answer.json '.+$r+{answer:$a[0],kind:"play"}' style.json | "$media" sound > play
jq -cn --argjson r "$routes" '$r+{kind:"line",voice:"luna",words:"Welcome home."}' | "$media" sound > checked
```

For a line or a radio look, choose a `deepgram/aura-2` voice by name. Use `luna` for friendly, natural speech, `thalia` for clear, energetic speech, `orion` for a calm, steady voice or `apollo` for a confident, relaxed voice. For delivery instructions in a look, use `{"model":"google/gemini-3.8-flash-tts","voice":"Charon","delivery":"quietly"}`. Gemini offers Charon (informative), Kore (firm), Puck (upbeat) and Zephyr (bright).

For a play, list in `visitors` the names of players its words mention who aren't in the answer. The voices call them "visitor", and the transcript keeps the names.

Radio splits Aura speech at word boundaries where possible to fit the speech limit (30 µUSD per UTF-8 byte). Each piece has its own speech reservation and check.

A clip needs the style's sounds. Pass the same `set` and `files` as for radio to hear place ambience and standing sounds from `answer.heard`. The free clip uses only shipped recordings. See the [rim example](../../../packages/world-pack-sdk/docs/visitor-policy/sounds.md#hear-the-rim-in-a-free-clip). A play or `ambience` needs its radio settings. Ambience can use just the built-in set without routes or keys. Pass a custom `set` like set.json with its files in `files`. The line command speaks and checks one line through the live provider.

In a living world, set `radio.acts.fasten`, `unfasten`, `force` or `bar` to a map from exit name or thing handle to sound key. For example, `"fasten": {"north": "bolt"}` replaces the door sound for that exit. Barring uses the barred thing’s handle. Bracing with a carried object uses its material and the floor.

For a drop in darkness, set the floor by place handle in `radio.places`, for example `"beacon.gallery": {"floor": "stone"}`. The clip uses the carried thing’s material and says “Something” without naming the room. The usual place name still selects the floor in light.

Use JSON `null` for a silent act. For example, `"ways": {"north": null}` in `radio` silences footsteps going north. `"acts": {"unfasten": {"east": null}, "drop": {"beacon.lamp": null}}` silences that latch and the lamp’s impact. A sound key in `drop` replaces the floor sound, including when bracing with a carried object. Omit a mapping to keep the usual sound. Speech and background sounds continue.

## Uploads and filter report

Use `AI_GATEWAY_API_KEY` for the judge (prices in USD per million tokens) and recordings. Set the [Nova-3 rate](https://vercel.com/ai-gateway/models/deepgram/nova-3) in micro-USD per minute. The gateway rounds each recording up to whole seconds.

```bash
policy='{"limitMicrousd":50000,"mode":"open","keep":"file","filters":{"violence":true,"hate":true,"words":null},"judge":{"model":"openai/gpt-4.1-mini","input":0.4,"output":1.6}}'
{ jq -cn --argjson p "$policy" '$p+{kind:"sound",transcribe:"deepgram/nova-3",billing:{kind:"duration",microusdPerMinute:(260000/60)}}'; cat recording.m4a; } | "$media" check > clean
jq -cn --argjson p "$policy" '$p+{kind:"filters"}' | "$media" check
```

Use `keep:"words"` for text alone. For a photo use `kind:"photo"` with `describe` containing `model`, `inputMicrousdPerToken` and `outputMicrousdPerToken` instead of transcription settings. Supply `ANTHROPIC_API_KEY`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and, for temporary credentials, `AWS_SESSION_TOKEN` alongside the judge key. This build has no known-image matcher. Photos are refused unless the owner explicitly sets `allowUnmatchedPhotos:true`.

A failed scene comparison writes one diagnostic per rejected painting or panel to stderr. Local and container hosts forward these lines. For example, `clockgrove-media: painting refused fact=light expected=daylight read=illuminated` identifies a daylight scene read as lamp light. Count by the first differing fact with `awk '/^clockgrove-media: painting refused / {print $4}' factory.log | sort | uniq -c`. Lettering is reported only as absent, present or different. An uncertain field reads `cant-tell`.

## World hosts

The local host calls `runMedia(job, frame, { gatewayKey, signal })` in
`runner.mjs` with a Buffer containing the command input. It receives stdout
as a Buffer. A rejected call has no usable bill. Keep the reservation and
do not retry. Input and output are each capped at 32 MiB.

For a Worker-owned container, override the image entrypoint with
`node /clockgrove/apps/media-factory/container.mjs`. Use only the private
container port 8080. Never publish this port or forward player requests.
`GET /ready` returns 204. POST the same frame to `/draw`, `/paint` or
`/sound`. A 200 carries the complete command output. A busy container
returns 503 with `Retry-After: 5` before dispatch, oversized input 413 and command failure 502.
Disconnecting cancels the child. Paid commands keep a separate process per job.

For free turns the private slot installs the verified pack with `PUT /assets`
and its SHA-256 hex `Digest` header when the active digest changes.
Requests for the same pack run together. A replacement waits for active jobs
before uploading the next pack.
The slot sends `X-Free: 1` on drawings and clips with the digest in the frame.
Two credential-free children keep the parsed look and up to 16 mastered
sound combinations in memory. They rebuild captions from the current view.
For 24 kHz PCM clips the renderer mixes decoded samples in memory using
the same loudness, peak and MP3 libraries as the shell command. Other
formats use the general Assetgrove mixer.
Each form runs one job at a time, with room for two pairs and a ten-second deadline including queue time. Failed
children are replaced on demand. The slot keeps up to 32 MiB of verified
frames by player, scope, view and pack. The world checks grants on every
request and again before delivery.

For uploads, start a **separate** container with
`node /clockgrove/apps/media-factory/container.mjs check`. It accepts only
`POST /check` and the readiness probe. Supply the upload provider variables
above to this container. The world writes the trusted policy line first and
streams the player's bytes immediately after it. Never let the player supply
the policy line. The local equivalent is `runCheck(readable, credentials, signal)`
with a Node readable stream. Both hosts enforce the same frame limits.
