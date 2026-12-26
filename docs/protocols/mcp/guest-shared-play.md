# Guest shared play

Bearerless [visitor play](../../../packages/world-pack-sdk/docs/visitors.md) requires `sharedGuests:true`.
Otherwise `guests-not-shared`.

Acts return `{outcome,look,perceived,speech,items}`. Outcomes:
`committed` (journaled text), `refused` (code/reason; [`sensitive-text`](../sensitive-text.md) adds `category`) `pending` (signed retry after three 5xxs) and `waiting` (for an earlier act to end; the look's `acts` says how its `id` turned out).

[People](../../world-and-play.md#player) match private play. Calls deliver unread [descriptions](../scene-protocol.md) (`perceived`)
and `speech` (`kind`: `say`, `emote`, `whisper`). Other outcomes consume neither.
`items` preserves engine order (`{category,text|speech,eventIds}`; joins/moves add
`personId`,`placeId`; text names). Rejoining storytellers cite eventIds, prioritizing player interests; no ranking/model calls.

[word-budget]: # (85)

## For one player alone

`private: true` marks part of an answer nobody else there could perceive, so a storyteller
in a group chat can send it privately. A whisper carries it on its `items`, `events`, `causes`
and `speech` entries, for its listener only. So do a guest's own [holdings](../../../packages/domain/docs/private-holdings.md):
each piece in their look, and the news of one dealt, shown or passed to them. Other parts have no `private` field.
`perceived`, plain text, has no mark, so it leaves that news out: read it in `items`. The whisperer's own `outcome` has none: the listener heard it.

[word-budget]: # (98)

## Identity and limits

[Guest tokens](../private-games/hosted.md) identify distinct journal/Why principals
(`guest:<sha256>`) and personas (`persona-guest-…`) via `clockgrove_guest_admission` only,
never identity-linked. Visitor commands and grants only, `public_scene` ceiling,
512-character speech, 64KiB arguments, [MCP budgets](world-tools.md#input-and-principal-limits),
per-subject request budget, 1,024 guests/world (`world-full`).

[word-budget]: # (38)

## Stepping out while play moves time

Use `shared_leave` with `stepOut: true` to step out. Apps send `visitor.stand` with
`stepOut: true`. Optional `peer` names another player by persona id. Optional `follow`
names a leader in their room. The pack chooses the body rule. Stepping out keeps
the player's place and skip vote. Their next committed act returns them and tells
them `steppedOutBy` when a peer declared the absence.

Act outcomes include `others` (persona ids with optional `steppedOut` mode)
and `clockChanges` (intervening milliseconds as decimal `elapsedMs` grouped by
`act`, including `wait`). Joining returns these directly. Only the player's own
committed act consumes the summary.

[word-budget]: # (103)

## Pages

- [Acting](guest-shared-play/acting.md)
- [Commons](guest-shared-play/commons.md)
- [Joining](guest-shared-play/joining.md)
- [Media](guest-shared-play/media.md)
- [Talking](guest-shared-play/talking.md)

[word-budget]: # (19)
