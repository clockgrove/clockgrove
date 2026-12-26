# Visitor Events

`2026-07-28` exposes `io.modelcontextprotocol/events` (SEP-3415 schemas via `events/list`).
Supply `shared_join`’s `{token}`, `start_game`’s `{token,gameId}` or bearer plus
`{tenantId,worldId,timelineId,spaceId}`. Ids are look’s.

- `visitor.speech` — `{speakerId,kind,text}` for audible `say`, visible `emote` or recipient-only `whisper`, which adds [`private: true`](guest-shared-play.md#for-one-player-alone).
- `visitor.arrived`/`visitor.left` — `{personId}` entering/leaving view.
- `visitor.place` — `{placeId}`. Conditions/exits.
- `visitor.outcome` — private `{outcome}`, `won` or `ended` ([turn](../../world-and-play.md#words-with-no-special-meaning) limit).

Private events require player credentials.
One-second `poll` (`events/poll`) or `push` (SSE `events/stream`) checks reauthorize
within [budgets](world-tools.md#input-and-principal-limits) until game/visitor end without refreshing inactivity.
Start live or resume independently of `perceived`. Signed shared cursors cover 128 scene positions.
Snapshots coalesce. Look after gaps.

[`visitor.news`](../world-news.md#telling-a-storyteller-that-has-gone): webhook only.
Other `webhook`s: signed visitors, to verified HTTPS `CLIENT_ORIGINS`
(five seconds, no redirects/retries). Renew (`events/subscribe`) within
25 seconds or cancel (`events/unsubscribe`). Resubscribe after isolate eviction.

Fallbacks: `shared_wait`, private `act {kind:"wait"}`, `wait_for_perceptions`.

[word-budget]: # (133)
