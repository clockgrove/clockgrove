import { decodeOpaqueId } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlKeptWorldStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import type { GuestTransfers } from "./guest-shared.js";

type PassConnection = <T>(run: (client: PostgreSqlClient) => Promise<T>) => Promise<T>;

// Match admit_world_guest without creating or renewing membership.
function guestPrincipal(guest: { issuer: string; subject: string }) {
  return "guest:" + sha256Hex(new TextEncoder().encode(guest.issuer + "\n" + guest.subject));
}

export function claimGuest(
  connect: PassConnection | undefined,
): NonNullable<GuestTransfers["claimGuest"]> {
  return async (account, scope, digest, guest) => {
    if (!connect) return "refused";
    const { tenantId, worldId, timelineId, spaceId } = scope;
    const authorization = {
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      principalId: decodeOpaqueId(account, "PrincipalId"),
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    } as const;
    return connect((client) =>
      withClientTransaction(client, { authorization }, async () => {
        const { rows } = await client.query(
          "SELECT clockgrove.claim_guest($1,$2,$3,$4,$5,$6,$7) AS result",
          [
            tenantId,
            worldId,
            timelineId,
            spaceId,
            guest ? guestPrincipal(guest) : null,
            guest?.stay ?? null,
            digest,
          ],
        );
        return (rows[0] as { result: string }).result;
      }),
    );
  };
}

/** Read as the verified guest, without admitting or returning them to play. */
export async function playerStay(
  connect: PassConnection | undefined,
  guest: { issuer: string; subject: string },
  scope: { tenantId: string; worldId: string; timelineId: string; spaceId: string | undefined },
) {
  if (!connect || !scope.spaceId) return undefined;
  const { tenantId, worldId, timelineId, spaceId } = scope;
  const principal = guestPrincipal(guest);
  const authorization = {
    tenantId: decodeOpaqueId(tenantId, "TenantId"),
    principalId: decodeOpaqueId(principal, "PrincipalId"),
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as const;
  const query = (sql: string, values: unknown[]) =>
    connect((client) =>
      withClientTransaction(client, { authorization }, () => client.query(sql, values)),
    );
  const { rows } = await query(
    `SELECT * FROM clockgrove.guest_signed_in($1,$2) AS claimed(signed_in)
     LEFT JOIN clockgrove.player_stay($1,$2,$3,$4) ON NOT claimed.signed_in`,
    [tenantId, worldId, timelineId, spaceId],
  );
  const current = rows[0] as { id: string; stay: string | null; signed_in: boolean };
  if (current.signed_in) return "signed-in" as const;
  if (!current.stay) return undefined;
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
