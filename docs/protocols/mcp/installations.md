# Installations

## Canonical installation governance

`PostgreSqlMcpInstallations` (`packages/persistence/src/postgres-mcp-installations.ts`, schema in
`db/schema/12_mcp.sql`) records an admitted discovery snapshot with scope, installing operator,
endpoint, server identity, protocol and schema hashes. It accepts no credential and makes no remote
call.

Only `runtime:mcp-install` (world owners' by default) may install, review, enable, bind, refresh or
revoke; actors, models and `runtime:world-operate` cannot. Authority is checked from canonical
membership inside the transaction.

An operator reviews an exact tool schema hash and assigns one effect class: `read`, `world-write`,
`external-write`, `destructive`, `network` or `cost`. Resources and prompts stay disabled. Refresh
compares the new snapshot with the pins:

- unchanged tools keep their reviews;
- changed or removed tools lose enablement and are listed in `drifted` until re-reviewed;
- a protocol change requires review of every tool.

Revocation is terminal. Each change writes an attributed Journal event in its transaction, storing
`operationJson` text so schema numbers survive the Journal's integer-only encoding.

[word-budget]: # (150)

## Authorized discovery composition

`McpInstallationService` (`packages/application/src/mcp-installation-service.ts`) checks
`runtime:mcp-install` before any DNS or HTTP, then runs discovery through `SafeMcpHttpClient`. The
caller supplies an installation ID and endpoint, never a snapshot. Authority is checked again in the
Journal transaction, so a grant revoked during discovery cannot commit. No transaction spans a
remote request.

Refresh reads endpoint and space from canonical storage and refuses inactive installations. A failed
discovery or rejected commit disables the whole installation and clears its reviews, under its own
command ID. If that disable is uncertain, it returns
`installation_change_failed`; treat the installation as unavailable. A disabled installation is
never reactivated: reconnect means a new installation. Network policy refusals stay readable codes;
other failures are fixed codes.

[word-budget]: # (117)

## Owned credential-backed discovery

`McpCredentialInstallation` owns one attempt and provider. It verifies installation authority
and fixes operator and scope before opening the provider for OAuth begin/callback, refresh
and discovery. Only `McpCredentialVault.use` supplies discovery’s bearer. OAuth metadata
endpoints never receive it. Raw and decoded credential echoes are refused.

- Installation requires credential connection and safe discovery before commit.
- Installation, OAuth refresh or discovery refresh failure disables installation and closes the provider.
- Canonical revocation precedes remote OAuth revocation.
- Cleanup accepts disabled or revoked installations.
- Known network-policy refusals (private target, unsafe redirect, DNS change) retain their codes.
  Other failures return generic credential-unavailable errors without remote text.

[word-budget]: # (107)

## Local runtime composition

`McpRuntimeOperator` retains provider ownership across authenticated OAuth begin/callback, refresh
and revoke requests. It checks installation authority before outbound work and Journal commits.
Browsers receive fixed refusal codes, discovery data and policy state, never credential references.

`pnpm dev:world` (`apps/runtime/local/world-entry.ts`) uses a per-run keyring, `clockgrove_mcp_secrets`
and a fixture-only network port (`apps/runtime/local/mcp-fixture.ts`, in-process reserved `.test`
origin). Its `researchConfiguration` routes actors' bound tools through the external-effects queue
([local world scenarios](../../runbooks/runtime.md#local-world-scenarios)).

`composeMcpOperator` requires direct secret database access, a dedicated keyring and network/OAuth
configuration. Workers route operator requests via `MCP_OPERATOR_DO` to one `McpOperatorDO` holding
sockets across callbacks and refreshes. It writes no Durable Object storage. Its name excludes credentials, endpoints and
installations. Provider closure disables credential installations. Pools never recreate lost owners.
`RuntimeComposition.mcpConfiguration` wires owner lifetime and actor revision notification.

`actor_mcp_admission` checks live participation and session-space membership, returning a
tenant/world/timeline registry across spaces without endpoints, owners or secrets. Actor owners
reload admission before claim, model context and proposal so revocation survives missed notifications.

[word-budget]: # (161)
