import {
  AuthorizationRefusedError,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
} from "@clockgrove/application";
import {
  decodeRuleFiringReadRequest,
  type PrincipalId,
  type RuleFiringReadRequest,
  type RuleFiringView,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type InspectorAccess,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  RuleFiringNotFoundError,
  readRuleFiring,
} from "@clockgrove/persistence";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

export { RuleFiringNotFoundError, RuleFiringReadDeadlineError } from "@clockgrove/persistence";

export function decodeRuleFiringInput(value: unknown): RuleFiringReadRequest {
  const input = decodeRuleFiringReadRequest(value);
  assertIdLengths(Object.values(input.scope));
  return input;
}

export class PostgreSqlRuleFiringInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(private readonly client: PostgreSqlClient) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  async inspect(
    input: RuleFiringReadRequest,
    context: TrustedExecutionContext,
  ): Promise<RuleFiringView> {
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
      if (!context.privacyCeiling.allowedCategories.includes("operator_evidence"))
        throw new AuthorizationRefusedError("inspection ceiling refused");
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
    const authorization = worldAuthorization(context);
    await this.audit.admit(authorization);
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const firing = await readRuleFiring(this.client, authorization, input);
      reasonCode = "served";
      return firing;
    } catch (error) {
      if (error instanceof RuleFiringNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(authorization, access(input, "allow", reasonCode));
    }
  }

  deny(
    input: RuleFiringReadRequest,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    correlationId?: import("@clockgrove/contracts").CorrelationId,
  ): Promise<void> {
    return this.audit.record(
      {
        tenantId: input.scope.tenantId,
        principalId,
        ...(correlationId === undefined ? {} : { correlationId }),
        privacyCeiling: NO_PRIVACY_CEILING,
      },
      access(input, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }
}

function access(
  input: RuleFiringReadRequest,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return {
    worldId,
    timelineId,
    spaceId,
    subject: "rule-firing",
    entryId: input.ruleFiringId,
    decision,
    reasonCode,
  };
}
