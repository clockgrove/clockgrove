# World tools

- `world_directory` lists members’ observable world/timeline/space scopes (`runtime:world-observe`).
- `world_status`, `entity_inspect` inspect authorized tenant/world/timeline/space scopes.
- `command_receipt` requires `runtime:world-inspect` and causal inspector privacy.
- `model_call_search` audits [Talk/background searches](../runs.md#inspector-api).
- `run_receipt`, `run_search` provide audited, rate-limited [run inspection](../runs.md#inspector-api) with participant-only payloads.
- `world_copy_point` takes the live scope, `version: 1` and your own `commandId` to locate a public act without inspector access.
- `world_fork` opens a [copy](../timelines.md#opening-an-earlier-point) with the live scope, `version: 1`, `forkRequestId` and `journalPosition` from `world_journal`. Use the returned scope to play. `world_close_copy` takes the live scope, `version: 1` and `branchTimelineId`.
- `world_journal` (audited, rate-limited), `runtime_state` (redacted, RLS) require `runtime:world-inspect` and `operator_evidence`.
- `event_why` explains events/commands/schedules via public decision evidence.
- `decision_counterfactual` tests an intervention in an authorized [preview](../scene-protocol.md).
- `command_submit` accepts typed [world commands](../runtime-world-commands.md) with `runtime:world-command` or clock grants (clock controls).
- `runtime_action` requires scoped `runtime:world-operate` for `repair-publication`, `replay-message`, `reconcile-publication`, `replace-owner`. Audit and operator limits apply.
- `world_start`, `world_enter`, `world_invite` start, enter and share a [private world](../private-worlds.md).
- `play_remove` ends another player’s membership by `personId` for the world leader or shared world owner.
- `moderation_reports`, `moderation_decide` and `moderation_undo` handle [player reports](player-reports.md).
- `media_status`, `media_collect`, app-only `media_send` [send files](../player-media.md#sending-a-file).
- `media_appeal` and `media_appeal_status` submit and follow a refusal with the sender’s `scope` and `appealToken`.
- `changeset_prepare`, `changeset_apply` return `changesets_unavailable_until_wave_7` without mutation.

Only successful single-world reads include owner-only same-origin `debugger` paths under
`/worlds/{tenantId}/{worldId}/{timelineId}/{spaceId}`.

- `world_status` `?debugger`.
- `world_fork` opens a [copy](../timelines.md#opening-an-earlier-point) with the live scope, `version: 1`, `forkRequestId` and `journalPosition` from `world_journal`. Use the returned scope to play. `world_close_copy` takes the live scope, `version: 1` and `branchTimelineId`.
- `world_journal`, `command_receipt`, `event_why` `?debugger=journal` plus `&event=<eventId>` for events.
- `entity_inspect` `?debugger=actors&actor=<objectId>`.
- `run_search`, `run_receipt`, `model_call_search` `?debugger=runs` plus `&run=<runId>`.

Talk stays session-only. Adapters cannot query SQL or grant access. Exchanges reauthenticate.
Dispatch rechecks identity/membership/grants/privacy for untrusted scopes.

## Command attribution and receipts

`command_submit` requires strict `/v1/runtime/commands` v1, returning a client-bound
receipt (committed, kernel-refused or denied) or fixed boundary error (e.g. [`sensitive-text`](../sensitive-text.md)).
Hosted `command_receipt` includes `receipt.traceId`.

The command owner seals `channel: mcp:<clientIdentity>` (verifying `<issuer>#<client>`,
token `azp` or fallback `client_id`, 1–128 printable characters) and required world persona
(initiator/effective actor). Headers/initialization cannot override either. Why shows channel.

## Input and principal limits

Arguments allow 64 KiB UTF-8 JSON, requests 128 KiB before parsing (`WORLD_MCP_MAX_REQUEST_BYTES`).
`clockgrove.reserve_world_mcp_request` (`db/schema/12_mcp.sql`) charges authenticated
principals across credentials/worlds/connections before dispatch, including refusals.
On a world with signed-in play, after bearer verification the runtime can inspect up to
the request limit for the destination and byte count only. The reader stops at the
limit regardless of Content-Length, without waiting for another chunk. For a visit,
the caller statement reserves the exchange and actual body work together. A refusal
ends the request before dispatch or further reads. Other requests retain separate
reservations. Upload dispatch still waits for the maximum body charge.
Each UTC database minute allows 60 exchanges and 240 units (1/exchange plus 1/started
4 KiB, 32 for invalid UTF-8 or oversized bodies). No refunds. Storage failures deny.
Errors have fixed categories. Tools trigger no models or billable actions.
