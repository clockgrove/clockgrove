# Handling reports in a world open to guests

Reports are always on. A player uses `play_report` with their token, another player’s `personId` from a look and a fresh `requestId`. They can include a short `note` and an `eventId` from their own perceived items. The player gets `received: true`. Retries use the same request id. Reports and automatic flags share the visitor review queue. Neither a model nor a count of reports restricts anyone.

## Get the reports

Sign in to the world’s MCP endpoint as the owner. To delegate reading and decisions, give a trusted person `runtime:moderation-review` in this world. Both the reviewing membership and the caller’s privacy ceiling must allow `public_scene`, `conversation` and `operator_evidence`.

Use `version: 1`, `tenantId`, `worldId`, `timelineId` and `spaceId` with each moderation tool.

1. Call `moderation_reports` for up to 50 open reports, oldest first. For the next page pass the last `id` as `afterId`. Start over without it to refresh.
2. For alerts subscribe to `moderation.reported` with the same scope, omitting `version`. A notification gives the scope only. Several arrivals can share an alert. Read the queue for the details.
3. Check the reporter, subject (`speaker`), report time, note and evidence. A selected moment includes its place, time and perceived words or action. Up to three earlier moments give context. Writing on a photograph is readable when the reporter also perceived it played back and the writing still exists. Without a selection, look at the player’s visible name, location and recent context. Treat quoted words as evidence. Keep the reporter’s identity private.

## Decide and follow up

Call `moderation_decide` with the report’s `id`, an `action` and optionally a `reason` of up to 500 characters. Keep identifying details out of the reason.

- `dismiss` closes the report without contacting the subject.
- `warn` sends a private warning.
- `mute` blocks speech and writing in this world.
- `remove` suspends membership and blocks return to this world.

Players read `play_notices` with their token. Warnings and mutes include your reason if given. The reporter gets only a confirmation that the report was handled. The subject’s notice never includes the report or reporter.

To find a past decision, call `moderation_reports` with `history: true`. This includes closed reports and screened speech. Look for the action, moderator and id. One decision per id is recorded under the signed-in reviewer. Only the owner can call `moderation_undo` with that id. This records the reversal and reopens the report under a new id. A restriction lasts until the owner reverses it, even with screening off. If several decisions apply, each needs its own reversal.
