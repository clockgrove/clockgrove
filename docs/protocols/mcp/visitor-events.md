# Visitor Events

`2026-07-28` exposes `io.modelcontextprotocol/events` (SEP-3415 schemas via `events/list`).
Supply `play_join`’s `{token}`, an [older game's](older-tools.md) `{token,gameId}` or bearer plus
`{tenantId,worldId,timelineId,spaceId}`. Ids are look’s.

- `visitor.perception` — with a living player’s `{token}`, each `play_look` item including its citations and privacy mark. Resume from the last cursor without consuming the look.
- `visitor.speech` — `{speakerId,kind,text}` for audible `say`, visible `emote` or recipient-only `whisper`, which adds [`private: true`](guest-play.md#for-one-player-alone).
- `visitor.arrived`/`visitor.left` — `{personId}` entering/leaving view.
- `visitor.place` — `{placeId}`. Conditions/exits.
- `visitor.outcome` — a player’s private `{outcome}` per game, `won` for their win or `ended` otherwise.

Private events require player credentials.
One-second `poll` (`events/poll`) or `push` (SSE `events/stream`) checks reauthorize
within [budgets](world-tools.md#input-and-principal-limits) until game/visitor end without refreshing inactivity.
Start live or resume independently of `perceived`. The speech, movement and place filters cover 128 scene positions.
Snapshots coalesce. Look after gaps.

[`visitor.news`](../world-news.md#telling-a-storyteller-that-has-gone): webhook only.
Other `webhook`s: signed visitors, to verified HTTPS `CLIENT_ORIGINS`
(five seconds, no redirects/retries). Renew (`events/subscribe`) within
25 seconds or cancel (`events/unsubscribe`). Resubscribe after isolate eviction.

Apps can [wait for items](play/play_view_perceptions.md) without events.

[word-budget]: # (135)
