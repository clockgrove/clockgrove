# Handling reports in a world open to guests

A player uses `play_report` with their token, another player’s `personId` from a look and a fresh `requestId`. They can include a short `note` and an `eventId` from their own perceived items. The player gets `received: true` only after the report is saved and the deployment has a reader. Retries use the same request id. Reports and automatic flags share the visitor review queue. Neither a model nor a count of reports restricts anyone.

A player can cite a moment directly from a live view or feed, even before looking or acting. Muting a speaker still lets the player report words heard before the mute. A bystander who saw a whisper can report the gesture. Reviewers see the gesture description without the private words.

## Review without a sign-in

If you deploy the world, you can review every game in its serving database, including private games with `trustedIssuers: []`. Use the same controlled `clockgrove_migrator` connection as deployment (`MIGRATION_DATABASE_URL`). Open a private psql session on the active database. Keep credentials and query results out of shell history, tickets and deployment logs.

Route [ClockgroveVisitorReport](../../runbooks/runtime.md#engine-telemetry) to whoever runs the deployment. The alert gives only the world ID. Several reports can share an alert. Check the queue regularly even if delivery fails.

Enter your individual operator name and list open reports across worlds.

```sql
\prompt 'Your operator name: ' reviewer
SELECT * FROM clockgrove.operator_reports(:'reviewer');
```

Each page holds up to 50 reports, oldest first. For the second page use `clockgrove.operator_reports(:'reviewer', 50, false)`. Increase the offset by 50 for each following page. Restart at zero after decisions change the list. Use `true` for history including closed reports.

Check the evidence below. Copy the report’s `tenantId`, `worldId` and `id` together. IDs repeat across games. For example, to mute the subject and later reverse that decision, run each statement separately with the same identifiers.

```sql
\prompt 'Tenant ID: ' tenant
\prompt 'World ID: ' world
\prompt 'Report ID: ' report
SELECT clockgrove.operator_decide(:'reviewer', :'tenant', :'world', :'report', 'mute', 'Stop the insults.');
SELECT clockgrove.operator_undo(:'reviewer', :'tenant', :'world', :'report');
```

The database records the login and the name you supply on each report read (`visitor_report_reads`), decision (`moderator`) and reversal (`reopenedBy`). A shared login cannot verify the name. Reversal reopens the report under a fresh ID.

## Review with a world sign-in

Sign in to the world’s MCP endpoint as the owner. To delegate reading and decisions, give a trusted person `runtime:moderation-review` in this world. Both the reviewing membership and the caller’s privacy ceiling must allow `public_scene`, `conversation` and `operator_evidence`.

Use `version: 1`, `tenantId`, `worldId`, `timelineId` and `spaceId` with each moderation tool.

1. Call `moderation_reports` for up to 50 open reports, oldest first. For the next page pass the last `id` as `afterId`. Start over without it to refresh.
2. For alerts subscribe to `moderation.reported` with the same scope, omitting `version`. A notification gives the scope only. Several arrivals can share an alert. Read the queue for the details.

## Read the evidence

Check the reporter, subject (`speaker`), report time, note and evidence. A selected moment includes its place, time and perceived words or action. Up to three earlier moments give context. Writing on a photograph is readable when the reporter also perceived it played back and the writing still exists. Without a selection, look at the player’s visible name, location and recent context. Treat quoted words as evidence. Keep the reporter’s identity private.

## Decide and follow up

Call `moderation_decide` with the report’s `id`, an `action` and optionally a `reason` of up to 500 characters. Keep identifying details out of the reason.

- `dismiss` closes the report without contacting the subject.
- `warn` sends a private warning.
- `mute` blocks speech and writing in this world.
- `remove` suspends membership and blocks return to this world.

Players read `play_notices` with their token. Warnings and mutes include your reason if given. The reporter gets only a confirmation that the report was handled. The subject’s notice never includes the report or reporter.

To find a past decision, call `moderation_reports` with `history: true`. This includes closed reports and screened speech. Look for the action, moderator and id. One decision per id is recorded under the signed-in reviewer. Only the signed-in owner can call `moderation_undo` with that id. This records the reversal and reopens the report under a new id. A restriction lasts until the owner or deployment operator reverses it, even with screening off. If several decisions apply, each needs its own reversal.
