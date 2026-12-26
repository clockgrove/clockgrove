# Credentials

## Credential boundary

`packages/application/src/mcp-credentials.ts` owns the credential provider (`McpCredentialVault`).
A credential belongs to the installing operator and the tenant/world/timeline/installation
scope. Canonical records hold only its opaque reference. Tokens and OAuth state are AES-GCM envelope
encrypted with scope-bound authenticated data, under a keyring separate from artifact keys.

- OAuth supports registered **public clients** only: no dynamic registration, no client secret.
- Scopes come from operator configuration, never server hints.
- The authorization endpoint must share the registered issuer's origin. Discovered endpoints pass
  DNS admission before returning the connect URL.
- The flow is authorization code with S256 PKCE, issuer binding and single-use state. State expires
  after ten minutes.
- Static tokens work too.
- Revocation sets an irreversible storage fence. A later compare-and-swap cannot reactivate it.
- Errors never include provider bodies, caller inputs or causes.

The storage port needs linearizable reads, atomic durable compare-and-swap and the irreversible
fence; an adapter never deletes a tombstone or reactivates a reference. Keep older key versions
until their rows are retired or re-encrypted. Never compose a memory store in production, or put
plaintext in events, run evidence, logs, traces, prompts, R2 keys or Durable Object names.

[word-budget]: # (194)

## PostgreSQL secret provider

`packages/persistence/src/postgres-mcp-secrets.ts` implements the storage port in its own schema.
Only `clockgrove_mcp_secrets` can reach it. This role permits login only on fixture staging. Forced RLS
binds each operation to tenant, world, timeline, installation and installing owner. SQL guards block
clearing a fence, changing scope, deleting tombstones and reusing a revision. The adapter sees only
sealed envelopes and opaque references and writes nothing to the Journal.

The provider holds one pinned session and an exclusive scope lock; opening it fences every
reference in that scope, so operators reconnect credentials after a restart. Never open one per
request. A competing provider fails while the lock is held; a connection error makes it unusable. Role
provisioning is in the [database runbook](../../runbooks/database.md#mcp-secret-provider-prerequisite).

[word-budget]: # (121)
