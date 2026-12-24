# Transport and untrusted discovery

`SafeMcpHttpClient` (`packages/application/src/mcp-network.ts`) requires `McpNetworkPort` adapters
to verify the original HTTPS hostname and pin connections to admitted addresses.

Only fixture staging's `apps/runtime/src/hosted-mcp.ts` may omit pinning, for
`https://mcp-staging.clockgrove.dev`: Workers cannot pin fetch or open TCP sockets to Cloudflare
fixture addresses. Strict public fetch blocks private, loopback and link-local connections without
own-zone overrides or custom Host headers; DNS checks cannot identify the connected IP.

- Require HTTPS without user info, fragments or queries.
- Reject literal or resolved private, loopback, link-local, metadata and special-purpose addresses
  with fixed codes.
- Every adapter checks DNS before and after each hop, rejecting changed address sets.
- Redirects preserve origin and method (307/308). Credentials never cross origins.
- Reject URLs containing raw or decoded bearers before dispatch (`credential_url_refused`).
- Errors omit remote error text.

`MCP_HTTP_LIMITS`: 3 redirects, 15 seconds and 1 MiB per request.

`RemoteHttpMcpDiscovery` (`packages/application/src/mcp-http.ts`) pins MCP protocol **2025-11-25**
([transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)). It
initializes, accepts JSON or finite SSE, and lists tools, resources (with templates) and prompts
with pagination; a persistent SSE stream fails at the deadline. Server identity, capabilities and
instructions are untrusted. Discovery has no `tools/call` or `resources/read`.

Discovery limits are 256 candidates, 16 pages per listing, depth 16,
16,384 nodes per value and 16,384 characters per string. Initialization and four listings
allow 66 requests total. Raising limits requires code changes.

Candidates start `enabled: false` with `effectClass: external-write` regardless of server hints.
Tool schemas must fit a bounded subset. Remote references, executable keywords or regex keywords
fail discovery. SHA-256 hashes cover key-sorted JSON, including tool input and output schemas.

[word-budget]: # (259)
