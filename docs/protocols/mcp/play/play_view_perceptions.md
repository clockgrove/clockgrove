# play_view_perceptions

[Guest play](../guest-play.md) · App only · Pass the player's `token`.

Start with `after: 0`. Read ordered `items`, `speech` and `perceived` without consuming the next look's unread items. Pass back `next`, the count of items this player has perceived in this world, as `after` to resume.

Set `waitMs` from 0 (default) to 30000 to wait for new items. A quiet wait returns empty lists and the same position.
