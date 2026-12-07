import {
  AuthorizationRefusedError,
  NO_PRIVACY_CEILING,
  type RuntimeAuthorizationDenial,
} from "@clockgrove/application";
import {
  type BrowserScope,
  ContractDecodeError,
  decodeBrowserScope,
  decodeOpaqueId,
  type ObjectId,
  type PolicyBindingView,
  type PrincipalId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type InspectorAccess,
  PolicyBindingNotFoundError,
  PolicyRetirementRefusedError,
  type PostgreSqlClient,
  PostgreSqlInspectorAudit,
  PostgreSqlPolicyBindings,
  PostgreSqlPolicyRetirements,
  withClientTransaction,
} from "@clockgrove/persistence";
import { GOVERN_GRANT } from "./cognition.js";
import { assertIdLengths, INSPECT_GRANT } from "./inspector.js";
import { assertWorldCommandContext, worldAuthorization } from "./world-commands.js";

export interface PolicyBindingsRequest {
  readonly scope: BrowserScope;
  readonly actorId: ObjectId;
}
export interface PolicyBindingRetireRequest extends PolicyBindingsRequest {
  readonly bindingId: string;
}
export interface PolicyBindingsView {
  readonly bindings: readonly (Omit<PolicyBindingView, "adoptedAt" | "expiresAt"> & {
    readonly adoptedAt: string;
    readonly expiresAt: string;
  })[];
}
export interface PolicyBindingRetirementView {
  readonly bindingId: string;
  readonly status: "retired";
  readonly retiredAt: string;
  readonly retiredBy: string;
}

function decode(
  value: unknown,
  retirement: boolean,
): PolicyBindingRetireRequest | PolicyBindingsRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ContractDecodeError("request", "object required");
  const input = value as Record<string, unknown>;
  const keys = [
    "schemaVersion",
    "tenantId",
    "worldId",
    "timelineId",
    "spaceId",
    "actorId",
    ...(retirement ? ["bindingId"] : []),
  ];
  if (
    Object.keys(input).length !== keys.length ||
    !keys.every((key) => key in input) ||
    input.schemaVersion !== 1
  )
    throw new ContractDecodeError("request", "invalid envelope");
  const scope = decodeBrowserScope({
    tenantId: input.tenantId,
    worldId: input.worldId,
    timelineId: input.timelineId,
    spaceId: input.spaceId,
  });
  const actorId = decodeOpaqueId(input.actorId, "ObjectId");
  assertIdLengths([...Object.values(scope), actorId]);
  if (!retirement) return { scope, actorId };
  if (
    typeof input.bindingId !== "string" ||
    input.bindingId.length === 0 ||
    new TextEncoder().encode(input.bindingId).length > 128
  )
    throw new ContractDecodeError("request.bindingId", "binding ID required");
  return { scope, actorId, bindingId: input.bindingId };
}
export function decodePolicyBindingsRequest(value: unknown): PolicyBindingsRequest {
  return decode(value, false);
}
export function decodePolicyBindingRetireRequest(value: unknown): PolicyBindingRetireRequest {
  return decode(value, true) as PolicyBindingRetireRequest;
}
type Subject = "actor-policy-bindings" | "actor-policy-retire";

/** Private binding reads and governed retirement share inspector authorization and audit. */
export class PostgreSqlPolicyBindingInspector {
  private readonly audit: PostgreSqlInspectorAudit;
  constructor(private readonly client: PostgreSqlClient) {
    this.audit = new PostgreSqlInspectorAudit(client);
  }
  inspect(
    input: PolicyBindingsRequest,
    context: TrustedExecutionContext,
  ): Promise<PolicyBindingsView> {
    return this.run(input, context, "actor-policy-bindings", INSPECT_GRANT, async () => {
      const authorization = worldAuthorization(context);
      const simulationTime = await withClientTransaction(
        this.client,
        { authorization },
        async () => {
          const result = await this.client.query(
            "SELECT clockgrove.policy_binding_simulation_time($1,$2,$3,$4,$5) AS simulation_time",
            [
              input.scope.tenantId,
              input.scope.worldId,
              input.scope.timelineId,
              input.scope.spaceId,
              input.actorId,
            ],
          );
          if (
            result.rows.length !== 1 ||
            (result.rows[0] as { simulation_time: string | null }).simulation_time === null
          )
            throw new PolicyBindingNotFoundError();
          return BigInt(
            (result.rows[0] as { simulation_time: string }).simulation_time,
          ) as SimTimeMs;
        },
      );
      const bindings = await new PostgreSqlPolicyBindings(this.client).read(
        authorization,
        { ...input.scope, actorId: input.actorId },
        simulationTime,
      );
      return {
        bindings: bindings.map((binding) => ({
          ...binding,
          adoptedAt: binding.adoptedAt.toString(),
          expiresAt: binding.expiresAt.toString(),
        })),
      };
    });
  }
  retire(
    input: PolicyBindingRetireRequest,
    context: TrustedExecutionContext,
  ): Promise<PolicyBindingRetirementView> {
    return this.run(input, context, "actor-policy-retire", GOVERN_GRANT, () =>
      new PostgreSqlPolicyRetirements(this.client).retire(
        worldAuthorization(context),
        input.scope,
        input.actorId,
        input.bindingId,
      ),
    );
  }
  deny(
    input: PolicyBindingsRequest,
    principalId: PrincipalId,
    denial: RuntimeAuthorizationDenial | undefined,
    subject: Subject = "actor-policy-bindings",
  ): Promise<void> {
    return this.audit.record(
      { tenantId: input.scope.tenantId, principalId, privacyCeiling: NO_PRIVACY_CEILING },
      access(input, subject, "deny", denial?.reasonCode ?? "authority-mismatch"),
    );
  }
  private async run<T>(
    input: PolicyBindingsRequest,
    context: TrustedExecutionContext,
    subject: Subject,
    grant: string,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      assertWorldCommandContext(context, input.scope, grant);
      if (!context.privacyCeiling.allowedCategories.includes("private_cognition"))
        throw new AuthorizationRefusedError("policy binding ceiling refused");
    } catch (error) {
      await this.deny(input, context.principalId, undefined, subject);
      throw error;
    }
    const authorization = worldAuthorization(context);
    if (subject === "actor-policy-bindings") await this.audit.admit(authorization);
    let reason: InspectorAccess["reasonCode"] = "failed";
    try {
      const output = await run();
      reason = "served";
      return output;
    } catch (error) {
      if (error instanceof PolicyBindingNotFoundError) reason = "not-found";
      if (error instanceof PolicyRetirementRefusedError) {
        await this.deny(input, context.principalId, undefined, subject);
        throw new AuthorizationRefusedError("policy retirement refused");
      }
      throw error;
    } finally {
      if (subject === "actor-policy-bindings")
        await this.audit.record(authorization, access(input, subject, "allow", reason));
    }
  }
}
function access(
  input: PolicyBindingsRequest,
  subject: Subject,
  decision: InspectorAccess["decision"],
  reasonCode: InspectorAccess["reasonCode"],
): InspectorAccess {
  const { worldId, timelineId, spaceId } = input.scope;
  return { subject, worldId, timelineId, spaceId, decision, reasonCode };
}

export { PolicyBindingNotFoundError };
