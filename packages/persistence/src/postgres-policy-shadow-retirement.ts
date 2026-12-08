import type { PolicyBindingScope, PrincipalId, SpaceId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** Rechecks retained comparisons as the world writer; exact retries preserve the immutable retirement. */
export class PostgreSqlPolicyShadowRetirement {
  constructor(private readonly client: PostgreSqlClient) {}

  async retireIfDisagreeing(
    scope: PolicyBindingScope & { readonly spaceId: SpaceId },
    bindingId: string,
    ceilingBp: number,
  ): Promise<boolean> {
    return withClientTransaction(
      this.client,
      {
        authorization: {
          tenantId: scope.tenantId,
          principalId: `system:world:${scope.worldId}` as PrincipalId,
          privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
        },
      },
      async () => {
        const result = await this.client.query(
          "SELECT clockgrove.retire_disagreeing_policy_binding($1,$2,$3,$4,$5,$6) AS retired",
          [scope.worldId, scope.timelineId, scope.spaceId, scope.actorId, bindingId, ceilingBp],
        );
        return (result.rows[0] as { retired: boolean }).retired;
      },
    );
  }
}
