import { decodeOpaqueId } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlKeptWorldStore,
  withClientTransaction,
} from "@clockgrove/persistence";

type PassConnection = <T>(run: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;

/** Read as the verified guest, without admitting or returning them to play. */
export async function playerStay(
  connect: PassConnection | undefined,
  guest: { issuer: string; subject: string },
  scope: { tenantId: string; worldId: string; timelineId: string; spaceId: string | undefined },
) {
  if (!connect || !scope.spaceId) return undefined;
  const { tenantId, worldId, timelineId, spaceId } = scope;
  // Match admit_world_guest without creating or renewing membership.
  const principal =
    "guest:" + sha256Hex(new TextEncoder().encode(guest.issuer + "\n" + guest.subject));
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(principal, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const query = (sql: string, values: unknown[]) =>
    connect((client) =>
      withClientTransaction(client, { authorization }, () => client.query(sql, values)),
    );
  const { rows } = await query("SELECT * FROM clockgrove.player_stay($1,$2,$3,$4)", [
    tenantId,
    worldId,
    timelineId,
    spaceId,
  ]);
  const current = rows[0] as { id: string; stay: string } | undefined;
  if (!current) return undefined;
  return {
    stay: current.stay,
    markPlayed: () =>
      connect((client) =>
        new PostgreSqlKeptWorldStore(client).markPlayed(authorization, worldId, null),
      ),
    record: () =>
      query(
        `INSERT INTO clockgrove.living_reports
    (tenant_id,world_id,timeline_id,space_id,principal_id,report_id,persona_id,operation,receipt,has_words)
    VALUES ($1,$2,$3,$4,$5,gen_random_uuid(),$6,'carried-on','{}',false)`,
        [tenantId, worldId, timelineId, spaceId, principal, current.id],
      ),
  };
}
