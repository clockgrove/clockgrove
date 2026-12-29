import type { PostgreSqlClient } from "@clockgrove/persistence";
import type { RuntimeScope } from "./types.js";

export const assistsOff = { code: "hints-off", reason: "Assists are off." } as const;

/** Inside the caller's authorized transaction, scoped by feed_cursor_owner. */
export async function playerAssists(
  client: PostgreSqlClient,
  scope: RuntimeScope,
  enabled?: boolean,
) {
  const keys = [scope.worldId, scope.timelineId];
  if (enabled !== undefined) {
    await client.query(
      `INSERT INTO clockgrove.member_feed_cursors
       (tenant_id,world_id,timeline_id,principal_id,journal_position,guest_assists)
       VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),0,$3)
       ON CONFLICT (tenant_id,world_id,timeline_id,principal_id)
       DO UPDATE SET guest_assists=excluded.guest_assists`,
      [...keys, enabled],
    );
    return enabled;
  }
  const { rows } = await client.query(
    `SELECT guest_assists FROM clockgrove.member_feed_cursors
     WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
       AND principal_id=clockgrove.runtime_principal_id()`,
    keys,
  );
  return (rows[0] as { guest_assists: boolean } | undefined)?.guest_assists ?? true;
}
