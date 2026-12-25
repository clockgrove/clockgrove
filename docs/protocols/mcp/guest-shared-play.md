# Guest shared play

Bearerless [visitor play](../../../packages/world-pack-sdk/docs/visitors.md) requires `sharedGuests:true`.
Otherwise `guests-not-shared`.

- `shared_join {token?}` joins/resumes with `{token,personaId,narrator,look,perceived,speech,items,howTo,suggestions}`.
  Pass `token` thereafter. Suggestions include `placeId`.
- `shared_look {placeId?}` lists place, exits, things, people, actions by id.
- `shared_go {exit,key?}`.
- `shared_attempt {text,key?}` (verbatim; becomes [one act](../visitor-anchors.md)).
- `shared_say`/`shared_emote {text,key?}` (aloud/attributed).
- `shared_whisper {personId,text,key?}` (confirms listener name).
- [`shared_talk {personId,text,talkId?}`](../guest-talk.md).
- `shared_wait {placeId?}`.
- `shared_commons {kind,...}` [builds/makes/votes/farms/trades](../../../packages/kernel/docs/commons.md#on-a-live-world).
- `shared_bring {item,key?}`/`shared_play {target,key?}` [bring/play media](../media-desk.md#bringing-it-into-the-world). A play takes `presents?` and adds [`media`](../media-desk.md#opening-it).
- `shared_write {target,text,key?}`, `shared_tear {target,confirm?,key?}`, `shared_reply {target,with,key?}`: [change one you hold](../media-desk.md#writing-on-it-tearing-it-up-and-answering-it).
- `shared_who_left {target,before?}`: who left it, when, what was done since.
- `shared_media`/`shared_media_page`/`shared_media_bring`: [desk](../media-desk.md#the-upload-page) notice, tickets, link, file. [`shared_media_delete {thingId?,item?}`](../media-desk.md#deleting-it).
- `shared_plot {plotId?,since?}` reads [your plot](../../../packages/kernel/docs/commons.md#visitor-plots) or open plots.
- `start_world {entry?,key?}`, `enter_world {invitation?,worldId?}`, `invite_to_world {kind?}`: [private worlds](../private-worlds.md).
- `shared_leave` leaves the world, putting down what you hold.
- `shared_retry {retry}` resends that [guest’s](../../world-and-play.md#player) command within five minutes (else `invalid-retry`).
- `shared_open {eventIds,day?}` returns perceived `events` as
  `{eventId,category,text|speech,why:{reasonCode,modality,causes}}` without consuming perceptions.
  Causes carry `{eventId,category,text|speech}`. Skips unknown/unperceived ids.

`shared_go`–`shared_play` return `{outcome,look,perceived,speech,items}`. Outcomes:
`committed` (journaled text), `refused` (code/reason; [`sensitive-text`](../sensitive-text.md) adds `category`) and `pending` (signed retry after three 5xxs).

People match private play. Calls deliver unread [descriptions](../scene-protocol.md) (`perceived`)
and `speech` (`kind`: `say`, `emote`, `whisper`). Pending/refused consume neither.
`items` preserves engine order (`{category,text|speech,eventIds}`; joins/moves add
`personId`,`placeId`; text names). Rejoining storytellers cite eventIds, prioritizing player interests; no ranking/model calls.

## For one player alone

`private: true` marks a part of an answer that nobody else there could perceive, so a storyteller
in a group chat can send it privately. A whisper carries it on its `items`, `events` or `causes`
entry and on its `speech`, for its listener only. A part others could perceive has no `private` field.
`perceived` is plain text and has no mark. The whisperer's own `outcome` has none: the listener heard it.

## Identity and limits

[Guest tokens](../private-games/hosted.md) identify distinct journal/Why principals
(`guest:<sha256>`) and personas (`persona-guest-…`) via `clockgrove_guest_admission` only,
never identity-linked. Visitor commands and grants only, `public_scene` ceiling,
512-character speech, 64KiB arguments, [MCP budgets](world-tools.md#input-and-principal-limits),
per-subject request budget, 1,024 guests/world (`world-full`).

[word-budget]: # (336)
