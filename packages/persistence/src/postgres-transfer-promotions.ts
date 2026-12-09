import type {
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
} from "@clockgrove/application";
import type { TransferPromotionReceipt, WorldMembershipId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** Resolve the original ordinary receipt under the current live membership. */
export function readTransferPromotion(
  client: PostgreSqlClient,
  author: RuntimeAuthorizationContext,
  scope: RuntimeAuthorizationScope,
  membershipId: WorldMembershipId,
  promotionId: string,
): Promise<TransferPromotionReceipt | null> {
  return withClientTransaction(
    client,
    { authorization: author, begin: "BEGIN READ ONLY" },
    async () => {
      const result = await client.query(
        "SELECT clockgrove.read_transfer_promotion($1,$2,$3,$4,$5,$6) AS receipt",
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, membershipId, promotionId],
      );
      return (result.rows[0] as { receipt: TransferPromotionReceipt | null }).receipt;
    },
  );
}
