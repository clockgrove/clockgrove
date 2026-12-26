# Older guest tools

These tools came before [the one way to play](guest-play.md). They still work and are removed with the old
private-game engine. Use the tool on the right.

| Older tool | Now |
| --- | --- |
| `start_game` | `play_start`, or `play_join` for the town |
| `resume_game` | `play_start` or `play_join` with a program's `guest` |
| `join_game`, `shared_join`, `enter_world` | `play_join` |
| `start_world` | `play_start` |
| `invite`, `withdraw_invitation`, `invite_to_world` | `play_invite`: a new [invitation](../../world-and-play.md#invitation) ends the last |
| `leave_game`, `shared_leave` | `play_leave` |
| `remove_visitor` | none yet (issue 2304): it still works for private games, but a private world's keeper cannot put a player out through the new tools |
| `look`, `view_state`, `shared_look`, `shared_plot` | `play_look` |
| `act`, `view_act` | `play_act` |
| `shared_examine`, `shared_go`, `shared_carry`, `shared_use`, `shared_ask`, `shared_order`, `shared_say`, `shared_emote`, `shared_whisper`, `shared_talk`, `shared_wait`, `shared_sleep`, `shared_try`, `shared_bring`, `shared_play`, `shared_write`, `shared_tear`, `shared_reply`, `shared_stand` | `play_act`, with the name after `shared_` as `kind` |
| `shared_attempt` | `play_act` with `words` |
| `shared_commons` | `play_act`, with the same `kind`, but `play-piece` to `play` a private piece, and [`play_undo`](guest-play.md#taking-back-an-act) for `undo`, `undo-agree` and `undo-decline` |
| `shared_retry` | `play_act` with `retry` |
| `wait_for_perceptions`, `view_perceptions` | `play_look`, `play_act` with `wait`, or [visitor events](visitor-events.md) |
| `why`, `shared_open`, `shared_who_left` | `play_why` |
| `recap` | `play_recap` |
| `shared_notebook` | `play_notebook` |
| `shared_sequence` | `play_act` once for each act, in order, up to the first neither `committed` nor `waiting` ([below](#several-acts-in-one-call)) |
| `hint` | `play_hint` |
| `shared_games` | `play_games` |
| `game_media`, `game_media_bring`, `shared_media`, `shared_media_bring` | `play_media` |
| `game_media_send`, `shared_media_send` | `play_media_send` |
| `game_media_delete`, `shared_media_delete` | `play_media_delete` |
| `turn_media` | `play_look` and `play_act` with [`turnMedia`](guest-play.md#pictures-and-sound-of-a-turn), passed each time; `turn_media` sets a private game's [own](../private-games/media.md#turn-pictures-and-sound-in-mcp), which the game remembers |

The private-game tools take `{gameId, token}` and answer as the
[private games HTTP API](../private-games/hosted.md) does ([answers](../private-games/answers.md),
[actions](../private-games/actions.md), [invitations](../private-games/play-together.md),
[programs](../private-games/programs.md)). `game.perception {gameId, token}` pushes such a game's
[perceptions](../private-games/perceptions.md) `{position, cause, perception}` from a decimal position, or
live without one.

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
