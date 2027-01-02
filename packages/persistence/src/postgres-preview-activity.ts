import type { BrowserScope } from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";

/** Holds the preview admission lock until this write transaction finishes. */
export async function admitPreviewActivity(
  client: PostgreSqlClient,
  scope: Pick<BrowserScope, "tenantId" | "worldId" | "timelineId">,
): Promise<boolean> {
  const result = await client.query(
    "SELECT clockgrove.admit_preview_activity($1,$2,$3) AS allowed",
    [scope.tenantId, scope.worldId, scope.timelineId],
  );
  return (result.rows[0] as { allowed: boolean }).allowed;
}
