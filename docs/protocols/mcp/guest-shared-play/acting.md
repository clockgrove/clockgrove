# Acting

`shared_look {placeId?}` lists place, exits, things, people, actions by id.

`shared_examine {target,key?}` tells [plain facts](../../../../packages/kernel/docs/examining.md).

`shared_go {exit,key?}`.

`shared_attempt {text,key?}` (verbatim; becomes [one act](../../visitor-anchors.md)).

`shared_wait {placeId?}`.

[`shared_sleep {until?,minutes?,key?}`](../../time-with-play.md#waiting).

`shared_open {eventIds,day?}` returns perceived `events` as
`{eventId,category,text|speech,why:{reasonCode,modality,causes}}` consuming none.
Causes carry `{eventId,category,text|speech}`. Skips unknown/unperceived ids.

`shared_carry {act,thingId,toId?,key?}`, `shared_use {toolId,targetId,use,key?}`, `shared_ask {characterId,act,...,key?}`: [handling things and characters](../../../../packages/kernel/docs/characters.md).

`shared_order {act,...,key?}`: [sending a character](../../../../packages/kernel/docs/orders.md).

[word-budget]: # (60)
