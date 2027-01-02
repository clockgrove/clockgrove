import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** Missing and foreign bindings are indistinguishable. */
export class PolicyBindingNotFoundError extends Error {
  constructor() {
    super("policy binding not found");
    this.name = "PolicyBindingNotFoundError";
  }
}
/** The principal lacks live actor-govern membership of the actor's space. */
export class PolicyRetirementRefusedError extends Error {
  constructor() {
    super("policy retirement refused");
    this.name = "PolicyRetirementRefusedError";
  }
}

/** PostgreSQL resolves principal, membership and simulation time for an immutable retirement. */
export class PostgreSqlPolicyRetirements {
  constructor(private readonly client: PostgreSqlClient) {}
  async retire(
    authorization: RuntimeAuthorizationContext,
    scope: BrowserScope,
    actorId: string,
    bindingId: string,
  ): Promise<{
    readonly bindingId: string;
    readonly status: "retired";
    readonly retiredAt: string;
    readonly retiredBy: string;
  }> {
    try {
      return await withClientTransaction(this.client, { authorization }, async () => {
        const result = await this.client.query(
          "SELECT binding_id, retired_at, principal_id FROM clockgrove.retire_actor_policy_binding($1,$2,$3,$4,$5)",
          [scope.worldId, scope.timelineId, scope.spaceId, actorId, bindingId],
        );
        const row = result.rows[0] as {
          binding_id: string;
          retired_at: string;
          principal_id: string;
        };
        return {
          bindingId: row.binding_id,
          status: "retired",
          retiredAt: String(row.retired_at),
          retiredBy: row.principal_id,
        };
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "P0002") throw new PolicyBindingNotFoundError();
      if (code === "42501") throw new PolicyRetirementRefusedError();
      throw error;
    }
  }
}
