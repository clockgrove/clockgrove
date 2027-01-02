# Visitor Events

`2026-07-28` exposes `io.modelcontextprotocol/events` (SEP-3415 schemas via `events/list`).
Supply `play_join`’s `{token}` or bearer plus
`{tenantId,worldId,timelineId,spaceId}`. Ids are look’s.

- `visitor.perception` — each living `play_look` item, citations and privacy mark included.
- `visitor.speech` — `{speakerId,kind,text}` for audible `say`, visible `emote` or recipient-only `whisper`, which adds [`private: true`](guest-play.md#for-one-player-alone).
- `visitor.arrived`/`visitor.left` — `{personId}` entering/leaving view.
- `visitor.place` — `{placeId}`. Conditions/exits.
- `visitor.media` — `{clip}` when this player’s delayed [turn media](guest-play.md#pictures-and-sound-of-a-turn) is ready to collect.
- `visitor.outcome` — a player’s private `{outcome}` per [game](../../world-and-play.md#game), `won` for their win or `ended` otherwise.

Resume perceptions, outcomes or media from each stream’s last acknowledged cursor, even with a crossing’s new token. None consumes the next look.
One-second `poll` (`events/poll`) or `push` (SSE `events/stream`) checks reauthorize
within [budgets](world-tools.md#input-and-principal-limits) until game/visitor end without refreshing inactivity.
Start live or resume independently of `perceived`. The speech, movement and place filters cover 128 scene positions.
Snapshots coalesce. Look after gaps.

[`visitor.news`](../world-news.md#telling-a-storyteller-that-has-gone): webhook only.
Speech, arrivals, departures and places allow signed visitor webhooks, to verified HTTPS `CLIENT_ORIGINS`
(five seconds, no redirects/retries). Renew (`events/subscribe`) within
25 seconds or cancel (`events/unsubscribe`). Resubscribe after isolate eviction.

Apps can [wait for items](play/play_view_perceptions.md) without events.

## Erasure sign-out

For erasure-enabled worlds the operator can set the Worker secret `ERASURE_WEBHOOKS`,
a JSON object keyed by trusted player issuer. Each value has a `url` on an HTTPS
`CLIENT_ORIGINS` origin and its own Standard Webhooks `secret` (`whsec_` plus
base64 of at least 32 random bytes). Keep the endpoint and key separate from all player subscriptions.

Confirmation queues `player.access-ended` atomically with revocation. The signed JSON
has `type`, `requestId`, `tenantId`, `worldId`, `issuer` and `subject`. End the app
session once per `webhook-id` and return 2xx even for a duplicate. Scheduled recovery
retries a missed acknowledgement after five minutes. It clears the delivery identity
on acknowledgement or on processing the expired job after 24 hours. A request without
a configured hook queues nothing. Sign-out does not certify completion of cleanup.
