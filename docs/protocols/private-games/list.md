# List retained games

Send `GET /v1/private-games` with the linked world owner's bearer token. The same
grants as the [model cost read](model-costs.md) apply. A nonowner receives 403
`forbidden`. A missing bearer token yields 401. Every attempt records a `list`
entry in `read_audit` with no game ID. Listing never extends a game's lifetime.

The response has `games` and `nextCursor`. Games appear in descending order of
`lastActiveAtMs`, then descending `gameId` for ties. Each entry contains:

- `gameId`, `startedAtMs` and `lastActiveAtMs`. Times are Unix milliseconds.
  Activity follows the player's [expiry refreshes](start-and-resume.md).
- `turn`, the active [turn](../../world-and-play.md#words-with-no-special-meaning) number, and `status`. A win gives `won`, reaching the
  active turn limit without a win gives `ended`, and other games are `playing`.
- `playerPseudonym`, stable for the same player within this world. The list
  contains no principal IDs, guest IDs or player text.
- `cost` with the game's accumulated `knownCostMicrousd` and `unknownCalls`
  from [model costs](model-costs.md). Each is an integer or a decimal string
  for large values. The known cost is a lower bound when any costs are unknown.

Omit `cursor` for the first page. Set `limit` to an integer from 1 to 100
(default 50). Pass the opaque `nextCursor` as the next request's URL-encoded
`cursor` until it is null. Each page reads live data after the previous page's
last sort key. New activity can move a game ahead of that key, so restart from
the first page to refresh the list. Invalid paging parameters yield 400.

[Owner MCP events](../mcp/owner-events.md) use the same audited list route with
only an `events` query parameter. Its JSON object supplies `type`, `idleSeconds`
(null except for inactivity) and `after` (null to start at head, then the previous
`next` position). The response includes entry `scope`, `next` and up to 100
`events` with `gameId`, `sequence` and `at` in Unix milliseconds. Creation and
player activity record transitions in the game transaction. Undo preserves a
win, and renewed play preserves earlier idle crossings. Records expire with the game.

[word-budget]: # (321)
