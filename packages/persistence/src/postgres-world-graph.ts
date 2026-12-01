import type {
  RuntimeAuthorizationContext,
  WorldGraphBatch,
  WorldGraphScope,
  WorldGraphStore,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";

import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

// The world graph's writer (issue 543, migration 0097). Every row is written by the world's system
// principal, `system:world:<world>` (0017), through `clockgrove.project_world_graph`, whose policies
// admit no other principal. Rows are public world facts, so the writer's ceiling is `public_scene`.

const WRITER_CEILING = JSON.stringify({ version: 1, allowedCategories: ["public_scene"] });

const systemPrincipal = (worldId: string) => `system:world:${worldId}`;

async function project(
  client: PostgreSqlClient,
  scope: WorldGraphScope,
  batch: WorldGraphBatch,
): Promise<number> {
  const result = await client.query(
    "SELECT clockgrove.project_world_graph($1, $2, $3, $4::jsonb) AS changed",
    [scope.tenantId, scope.worldId, scope.timelineId, JSON.stringify(batch)],
  );
  return Number((result.rows[0] as { changed: number | string }).changed);
}

/**
 * Writes a batch inside the caller's open transaction, the one that commits the causing event: it
 * switches the transaction-local principal and ceiling to the world's system principal for the one
 * statement and restores `restore` after it. Three statements; a failure aborts the transaction,
 * which also discards the switch.
 */
export async function writeWorldGraphInTransaction(
  client: PostgreSqlClient,
  scope: WorldGraphScope,
  batch: WorldGraphBatch,
  restore: RuntimeAuthorizationContext,
): Promise<number> {
  await client.query(
    "SELECT set_config('app.principal_id', $1, true), set_config('app.privacy_ceiling', $2, true)",
    [systemPrincipal(scope.worldId), WRITER_CEILING],
  );
  const changed = await project(client, scope, batch);
  await client.query(
    "SELECT set_config('app.principal_id', $1, true), set_config('app.privacy_ceiling', $2, true)",
    [restore.principalId, JSON.stringify(restore.privacyCeiling)],
  );
  return changed;
}

/** The rebuild's store: each batch in its own transaction, as the world's system principal. */
export class PostgreSqlWorldGraphStore implements WorldGraphStore {
  constructor(private readonly client: PostgreSqlClient) {}

  project(scope: WorldGraphScope, batch: WorldGraphBatch): Promise<number> {
    return withClientTransaction(
      this.client,
      {
        authorization: {
          tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
          principalId: decodeOpaqueId(systemPrincipal(scope.worldId), "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        },
      },
      () => project(this.client, scope, batch),
    );
  }
}
