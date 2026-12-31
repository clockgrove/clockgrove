# play_sequence

[Guest play](../guest-play.md) · Pass the player’s `token` once for the whole message.

Send `{acts}` with 1–8 entries, each with `tool`, its fields except the token and its own fresh key.
Choose `attempt`, `carry`, `emote`, `examine`, `go`, `say`,
`use` or `whisper`. Read `results` in order from `position` 1. Each gives the tool and
answer. After any status except `committed` or `waiting`, later results say `skipped` with `stoppedAt`.
Earlier acts stand. Recover an `action-unknown` act alone with its original key.
