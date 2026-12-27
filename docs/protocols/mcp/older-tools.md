# Older guest tools

These tools for a [player](../../world-and-play.md#player) have [play equivalents](guest-play.md).

| Older tool | Now |
| --- | --- |
| `shared_join`, `enter_world` | `play_join` |
| `start_world` | `play_start` |
| `shared_leave` | `play_leave` |
| `shared_look`, `shared_plot` | `play_look` |
| `shared_examine`, `shared_go`, `shared_carry`, `shared_use`, `shared_ask`, `shared_order`, `shared_say`, `shared_emote`, `shared_whisper`, `shared_talk`, `shared_wait`, `shared_sleep`, `shared_try`, `shared_bring`, `shared_play`, `shared_write`, `shared_tear`, `shared_reply`, `shared_stand` | `play_act`, with the name after `shared_` as `kind` |
| `shared_attempt` | `play_act` with `words` |
| `shared_commons` | `play_act`, with the same `kind`, but `play-piece` to `play` a private piece, and [`play_undo`](guest-play.md#taking-back-an-act) for `undo`, `undo-agree` and `undo-decline` |
| `shared_retry` | `play_act` with `retry` |
| `shared_open`, `shared_who_left` | `play_why` |
| `shared_notebook` | `play_notebook` |
| `shared_sequence` | `play_act` once for each act, in order, up to the first neither `committed` nor `waiting` ([below](#several-acts-in-one-call)) |
| `shared_games` | `play_games` |
| `shared_media`, `shared_media_bring` | `play_media` |
| `shared_media_send` | `play_media_send` |
| `shared_media_delete` | `play_media_delete` |
| `invite_to_world` | `play_invite` |

[word-budget]: # (340)

## Several acts in one call

`shared_sequence {token, acts}` takes one to eight acts, each `{tool, …}` with that tool's own fields but the
token, and a `key` of its own to keep for a retry. The tools are `shared_attempt`, `shared_carry`,
`shared_emote`, `shared_examine`, `shared_go`, `shared_say`, `shared_use` and `shared_whisper`.

`results` has one entry an act, in order: its `position` from 1, its `tool` and that tool's answer. The first
refused or pending act stops the rest, which answer `outcome: {status: "skipped", stoppedAt}`, `stoppedAt` being
the position that stopped them. Earlier acts stand. An act that is `waiting` keeps its place. Tell the player of the skipped ones too.

A `pending` act with code `action-unknown` may have been done. Send only that act again, with its
original `key`; without a key, look first, since repeating it could do it twice. The acts after it were
never sent, so send them once it is `committed`.

[word-budget]: # (150)
