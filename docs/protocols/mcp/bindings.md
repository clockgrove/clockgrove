# Scoped binding policy and registry admission

`McpBinding` and `PostgreSqlMcpBindings` store binding policy. A change needs `runtime:mcp-install`
and writes a `McpBindingChanged` Journal event with its row. The database rechecks membership,
refuses actor identities and direct writes, and increments the installation revision.

A binding names an exact tool/protocol/schema pin, one tenant/world/timeline/actor/session scope,
and an enabled allow or deny. Policy fields:

| Field | Meaning |
| --- | --- |
| Input fields | Top-level argument allowlist; empty allows none. |
| Destinations | Exact allowlist; empty allows none. |
| Calls | Limit; zero grants no use. |
| Effect classes | Allowed classes. |
| Budget | Microdollars. |
| Expiry | UTC; rechecked at authorization. |
| `idempotency` | `none` (default), `application` or `provider`; see [governed writes](writes.md#governed-writes-and-human-controls). |

`resolveMcpCapabilityRegistry` adds remote tools to the existing `CapabilityRegistry`. A remote name
includes installation ID, tool ID, protocol version and schema hash. A tool is granted only if the
installation is active, a current review enables the exact pin, the tool is not drifted, and a
matching binding allows it. Server descriptions never become instructions. Unsupported schema
keywords fail closed.

Resolution order:

1. Any enabled matching deny blocks, including an ancestor deny or one on an older pin. Denies never
   expire.
2. Otherwise the most specific allow wins; equally specific allows intersect.
3. A trusted session approval can only narrow.

Missing destination or cost metadata refuses use.

[word-budget]: # (236)
