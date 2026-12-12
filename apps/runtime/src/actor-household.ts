import {
  GraphNodeNotFoundError,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
} from "@clockgrove/application";
import {
  type ActorHouseholdRequest,
  type ActorHouseholdView,
  decodeActorHouseholdRequest,
  type PrincipalId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type InspectorAccess,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  readActorHousehold,
} from "@clockgrove/persistence";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

export function decodeActorHouseholdInput(value: unknown): ActorHouseholdRequest {
  const input = decodeActorHouseholdRequest(value);
  assertIdLengths([...Object.values(input.scope), input.actorId]);
  return input;
}

export class PostgreSqlActorHouseholdInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(private readonly client: PostgreSqlClient) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }

  async inspect(
    input: ActorHouseholdRequest,
    context: TrustedExecutionContext,
  ): Promise<ActorHouseholdView> {
    try {
      assertWorldCommandContext(context, input.scope, INSPECT_GRANT);
    } catch (error) {
      await this.deny(input, context.principalId, undefined, context.correlationId);
      throw error;
    }
    const authorization = worldAuthorization(context);
    await this.audit.admit(authorization);
    let reasonCode: InspectorAccess["reasonCode"] = "failed";
    try {
      const page = await readActorHousehold(this.client, authorization, input);
      reasonCode = page.subjective === "withheld" ? "withheld" : "served";
      return page;
    } catch (error) {
      if (error instanceof GraphNodeNotFoundError) reasonCode = "not-found";
      throw error;
    } finally {
      await this.audit.record(authorization, access(input, "allow", reasonCode));
    }
  }

  deny(
    input: ActorHouseholdRequest,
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
  input: ActorHouseholdRequest,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return {
    worldId,
    timelineId,
    spaceId,
    subject: "actor-household",
    entryId: input.actorId,
    decision,
    reasonCode,
  };
}
