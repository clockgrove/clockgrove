# play_view_act

[Guest play](../guest-play.md) · App only · Pass the player's `token`.

Send one complete `action` from the current [look](play_view_state.md)'s `may.act`. A stale choice, extra field or filled-in form gets `unlisted-action`. The world still judges the act.

Repeat with the same optional `key` to recover the first answer even when the choice has gone away. Object field order never matters. A different action with that key gets `key-reused`.
