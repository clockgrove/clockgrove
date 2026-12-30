# First-party world MCP and remote installation

## First-party server readiness

`RUNTIME_ORIGIN/mcp` accepts [trusted bearers](../runbooks/runtime.md#first-party-world-mcp-connection)
or [guests](../world-and-play.md#player). Missing `RUNTIME_ORIGIN` yields 503 `mcp_unavailable`.
No MCP credentials, OAuth authorization or consent screens.

`apps/runtime/src/world-mcp-endpoint.ts` verifies credentials, durably reserves principal
capacity and dispatches to `RuntimeWorker`. Per-request `createMcpHandler` servers
(`world-mcp-server.ts`) persist no sessions, credentials, subscriptions or actor memory.

Both guest and signed-in calls refuse oversized envelopes (over 128 KiB, excluding streamed
file content) with HTTP 413 and JSON-RPC error code `-32013` (`request_too_large`).
Malformed JSON or UTF-8 returns HTTP 400 with code `-32600`.

Stateless versions share tools, grants, envelopes. `2026-07-28` returns finite JSON
except [owner](mcp/owner-events.md), [visitor](mcp/visitor-events.md) and [game](mcp/guest-play.md) push streams.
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
- [Installations](mcp/installations.md)
- [Older guest tools](mcp/older-tools.md)
- [Owner events](mcp/owner-events.md)
- [Governed research](mcp/research.md)
- [Token authentication](mcp/token-authentication.md)
- [Visitor Events](mcp/visitor-events.md)
- [World tools](mcp/world-tools.md)
- [Writes](mcp/writes.md)
