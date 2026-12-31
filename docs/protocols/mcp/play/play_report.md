# play_report

[Guest play](../guest-play.md) · Pass the player’s `token`.

`play_report {personId, requestId, eventId?, note?}`

Use the other player’s id from the look. Optionally pick one of their perceived `eventIds` and add a note of up to 500 characters. Use a fresh request id, reusing it only for a retry. Tell the player when `received` is true. [Reviewers](../player-reports.md) can see who filed it. Check [play_notices](play_notices.md) for a response.
