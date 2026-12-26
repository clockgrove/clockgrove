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

## Several acts in one message

Send `shared_sequence` with one guest token and up to eight acts. For “go north, then go up”:

```json
{"token":"…","acts":[{"tool":"shared_go","exit":"north","key":"walk-1"},{"tool":"shared_go","exit":"up","key":"walk-2"}]}
```

Use each listed tool's fields without its token. Give each act a distinct key and keep it on retry.
For free-form acts, pass each one's exact words to `shared_attempt`.

Read `results` in order. Each has its one-based
`position`, `tool` and ordinary answer. A refusal or pending answer stops the sequence. An act that is `waiting` keeps its place, and the next waits behind it.
Later positions have `outcome.status` of `skipped` and `outcome.stoppedAt` naming the stopping
position. Report them too. Earlier acts stand. For a pending `action-unknown`, retry only that act with its original
key. Without a key, look first. Repeating it could act twice.

[word-budget]: # (130)

## Acts given ahead

Send `shared_stand` with `token`, a fresh `key` and one [instruction](../../../../packages/kernel/docs/standing.md). For example, to follow a friend, send `instruction: {kind: "follow", personaId: friend}` using their id from `people`.

For “I'll help you lift the chest”, use `{kind: "lift", personaId: friend, objectId: chest}`. Later the friend calls `shared_commons` with `kind: "lift"`, the same object and the helper's id as `personId`. Both must still be there. The helper need not be online.

Use `{kind: "task", task: "listen"}` to keep listening or `{kind: "wait", perception: "arrival"}` to wait for company. Each instruction replaces the previous one. Use `{kind: "stop"}` to cancel. On return, check `shared_look` and tell only this player their `standing.instruction` or why it ended (`standing.ended`), including anything that roused them.

[word-budget]: # (155)
