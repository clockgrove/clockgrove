import {
  AuthorizationRefusedError,
  InspectorRateLimitedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import {
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

export async function configureReferee(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: string | BrowserScope,
  settings: { readonly enabled: boolean; readonly limitMicrousd: number },
): Promise<void> {
  if (
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token"
  )
    throw new AuthorizationRefusedError("Referee configuration requires a person.");
  if (
    typeof settings.enabled !== "boolean" ||
    !Number.isSafeInteger(settings.limitMicrousd) ||
    settings.limitMicrousd < 0
  )
    throw new RangeError("Invalid referee settings.");
  await withClientTransaction(client, { authorization }, async () => {
    await client.query("SELECT clockgrove.configure_referee($1,$2,$3,$4)", [
      authorization.tenantId,
      typeof scope === "string" ? scope : scope.worldId,
      settings.enabled,
      settings.limitMicrousd,
    ]);
    if (typeof scope !== "string")
      await client.query(
        "SELECT clockgrove.record_inspector_access($1,$2,$3,NULL,'allow','served','usage-budget','referee')",
        [scope.worldId, scope.timelineId, scope.spaceId],
      );
  }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === "CG013") throw new InspectorRateLimitedError();
    throw error;
  });
}

export interface RefereeVisitor {
  readonly worldId: string;
  readonly timelineId: string;
  readonly partitionId: string;
  readonly spaceId: string;
  readonly worldMembershipId: string;
  readonly personaId: string;
}

/** Commit the gateway ceiling before dispatch. Even an interrupted call consumes its ceiling. */
export async function reserveRefereeModelCall(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  visitor: RefereeVisitor,
  ceilingMicrousd: number,
): Promise<boolean> {
  return (
    (await reserveRefereeModelCallResult(client, authorization, visitor, ceilingMicrousd)) ===
    "admitted"
  );
}

export async function reserveRefereeModelCallResult(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  visitor: RefereeVisitor,
  ceilingMicrousd: number,
): Promise<"admitted" | "referee-off" | "referee-budget" | "unavailable"> {
  if (
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    !Number.isSafeInteger(ceilingMicrousd) ||
    ceilingMicrousd <= 0
  )
    return "unavailable";
  if (joinsWorldCommandGroup(client))
    throw new Error("a referee reservation must commit on its own client");
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      "SELECT clockgrove.reserve_referee_model_call_result($1,$2,$3,$4,$5,$6,$7,$8) AS result",
      [
        authorization.tenantId,
        visitor.worldId,
        visitor.timelineId,
        visitor.partitionId,
        visitor.spaceId,
        visitor.worldMembershipId,
        visitor.personaId,
        ceilingMicrousd,
      ],
    );
    const result = (rows[0] as { result: unknown } | undefined)?.result;
    return result === "admitted" || result === "referee-off" || result === "referee-budget"
      ? result
      : "unavailable";
  });
}
