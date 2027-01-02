# Token authentication

`/mcp` and `/v1/*` route `Authorization: Bearer <token>` through
`apps/runtime/src/trusted-issuers.ts`. The installation checks [guest handles](guest-play.md#guest-credentials)
against its ledger. For signed credentials it verifies issuer, audience, expiry and signature.
A member’s issuer and subject require an existing identity
link to a principal. MCP never enrolls, links or grants. Invalid or missing credentials outside
[guest](../../world-and-play.md#player) [play](guest-play.md) return 401 with
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`.

RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp` and
`/.well-known/oauth-protected-resource` names `RUNTIME_ORIGIN/mcp` and trusted OIDC
`authorization_servers`, excluding shared-key and test issuers. Authorization uses
the mapped principal without OAuth scopes.

Tokens never persist. Issuers can halt issuance. Exchanges check issuer availability,
principal, membership and link revocation. Browsers require runtime origin or
`CLIENT_ORIGINS` membership. Native clients without `Origin` authenticate by token.

## Real path and attacks

Worker tests (`apps/runtime/test/`)

- `world-mcp-public.postgres.test.ts` — attribution, Why channel, private redaction, scope, immediate grant/link revocation.
- `trusted-issuers.journey.test.ts` — token verification, challenge, metadata.
- `guest-mcp.journey.test.ts` — hosted bearerless isolation, both versions, cave wins, owner refusals.
- `guest-mcp-surface.journey.test.ts` (golden),
  `guest-shared-{join,speech,attempt,go,open,refusals}`, `guest-private-{attempt,events}`
  `.journey.postgres.test.ts` — local guests and signed visitors,
  poll/stream delivery, citations, limits, impersonation and opt-in refusals.

`tests/database/authorization.sql` covers RLS and privilege attacks including principal budgets.
