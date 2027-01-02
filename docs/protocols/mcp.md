# First-party world MCP and remote installation

## Living worlds

For [players](../world-and-play.md#player), start with [guest credentials](mcp/guest-play.md#guest-credentials) or
[trusted programs](mcp/guest-play.md#programs). Read [a turn’s answer](mcp/guest-play.md#answers-inside-a-world)
and [follow the push stream](mcp/visitor-events.md). For other calls see
[news and passes](mcp/shared.md) and [HTTP calls](mcp/http.md).
Use the [refusal guide](mcp/refusals.md) before retrying.

- [`play_act`](mcp/play/play_act.md)
- [`play_games`](mcp/play/play_games.md)
- [`play_hear`](mcp/play/play_hear.md)
- [`play_hint`](mcp/play/play_hint.md)
- [`play_invite`](mcp/play/play_invite.md)
- [`play_join`](mcp/play/play_join.md)
- [`play_leave`](mcp/play/play_leave.md)
- [`play_look`](mcp/play/play_look.md)
- [`play_media`](mcp/play/play_media.md)
- [`play_media_delete`](mcp/play/play_media_delete.md)
- [`play_media_send`](mcp/play/play_media_send.md)
- [`play_mute`](mcp/play/play_mute.md)
- [`play_muted`](mcp/play/play_muted.md)
- [`play_notebook`](mcp/play/play_notebook.md)
- [`play_notices`](mcp/play/play_notices.md)
- [`play_recap`](mcp/play/play_recap.md)
- [`play_remove`](mcp/play/play_remove.md)
- [`play_report`](mcp/play/play_report.md)
- [`play_sequence`](mcp/play/play_sequence.md)
- [`play_start`](mcp/play/play_start.md)
- [`play_undo`](mcp/play/play_undo.md)
- [`play_unmute`](mcp/play/play_unmute.md)
- [`play_view_act`](mcp/play/play_view_act.md)
- [`play_view_perceptions`](mcp/play/play_view_perceptions.md)
- [`play_view_state`](mcp/play/play_view_state.md)
- [`play_why`](mcp/play/play_why.md)
- [`play_worlds`](mcp/play/play_worlds.md)

## First-party server readiness

`RUNTIME_ORIGIN/mcp` accepts [trusted bearers](../runbooks/runtime.md#first-party-world-mcp-connection)
or [guests](mcp/guest-play.md#guest-credentials). Missing `RUNTIME_ORIGIN` yields 503 `mcp_unavailable`.
No MCP credentials, OAuth authorization or consent screens.

`apps/runtime/src/world-mcp-endpoint.ts` verifies credentials, durably reserves principal
capacity and dispatches to `RuntimeWorker`. Per-request `createMcpHandler` servers
(`world-mcp-server.ts`) persist no sessions, credentials, subscriptions or actor memory.

Both guest and signed-in calls refuse oversized envelopes (over 128 KiB, excluding streamed
file content) with HTTP 413 and JSON-RPC error code `-32013` (`request_too_large`).
Malformed JSON or UTF-8 returns HTTP 400 with code `-32600`.

Stateless versions share tools, grants, envelopes. `2026-07-28` returns finite JSON
except for push streams of [owner events](mcp/owner-events.md) and [visitor events, including game outcomes](mcp/visitor-events.md).
`2025-11-25` returns one JSON message without `mcp-session-id`, refusing server-to-client requests and GET streaming.

## Remote MCP installation

Operators install servers, review tools and bind actors ([composition](mcp/installations.md#local-runtime-composition),
[procedure](../runbooks/runtime.md#local-operator-lifecycle)). Hosted MCP and research require
fixture staging bindings and Workers
[`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)
for adapter composition. Each fixture staging deploy publishes a separate MCP Worker.
Wave 8 verifies serving location (`request.cf.colo`) against a unique actor query.
Other dictionary replies stay deterministic.
The [egress receipt](../runbooks/runtime.md#remote-mcp-installation-readiness) requires
`X-Clockgrove-MCP-Strictly-Public: true` and a public adapter lookup during a completed
research turn. Local runs cannot attest Workers routing.

## Pages

- [Approvals](mcp/approvals.md)
- [Apps a world includes](mcp/apps.md)
- [Scoped binding policy and registry admission](mcp/bindings.md)
- [Credentials](mcp/credentials.md)
- [Transport and untrusted discovery](mcp/discovery.md)
- [Effect ledger](mcp/effect-ledger.md)
- [Guest play](mcp/guest-play.md)
- [Living HTTP calls](mcp/http.md)
- [Installations](mcp/installations.md)
- [Owner events](mcp/owner-events.md)
- [Handling reports in a world open to guests](mcp/player-reports.md)
- [Living refusals](mcp/refusals.md)
- [Governed research](mcp/research.md)
- [News and passes](mcp/shared.md)
- [Token authentication](mcp/token-authentication.md)
- [Visitor Events](mcp/visitor-events.md)
- [World tools](mcp/world-tools.md)
- [Writes](mcp/writes.md)
