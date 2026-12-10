import {
  AuthorizationRefusedError,
  PreviewCredentialDenied,
  type RuntimeAuthorizationScope,
} from "@clockgrove/application";
import { CHANGESET_MAX_BYTES } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

type Reference = { subject: string; id: string; reference?: string; preview?: boolean };
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Inspect the submitted source, answers and confirmation before their live compilation. */
export async function refusePreviewPromotionCredentials(
  client: PostgreSqlClient,
  caller: TrustedExecutionContext,
  branch: RuntimeAuthorizationScope,
  promotionId: string,
  values: readonly unknown[],
): Promise<void> {
  const references: Reference[] = [];
  const seen = new Set<object>();
  const pending = values.map((value) => ({
    value,
    scope: undefined as Record<string, unknown> | undefined,
  }));
  // Each serialized node consumes at least a byte of the existing changeset byte allowance.
  let remaining = CHANGESET_MAX_BYTES;
  const append = (children: readonly unknown[], scope: Record<string, unknown> | undefined) => {
    if (children.length > remaining)
      throw new AuthorizationRefusedError("promotion input exceeds changeset bound");
    for (const value of children) pending.push({ value, scope });
  };
  while (pending.length) {
    if (--remaining < 0)
      throw new AuthorizationRefusedError("promotion input exceeds changeset bound");
    const { value, scope: inherited } = pending.pop()!;
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      append(value, inherited);
      continue;
    }
    const item = object(value)!;
    const scope = object(item.scope) ?? (typeof item.timelineId === "string" ? item : inherited);
    const preview =
      scope?.tenantId === branch.tenantId &&
      scope.worldId === branch.worldId &&
      scope.timelineId === branch.timelineId;
    if (typeof scope?.installationId === "string" && typeof item.reference === "string")
      references.push({
        subject: "installation-credential",
        id: scope.installationId,
        reference: item.reference,
        preview,
      });
    if (preview && typeof item.credential === "string")
      references.push({ subject: "model-provider-credential", id: item.credential });
    if (typeof item.approvalId === "string")
      references.push({ subject: "effect-approval", id: item.approvalId });
    append(Object.values(item), scope);
  }
  if (references.length === 0) return;
  const unique = [
    ...new Map(
      references.map((ref) => [
        `${ref.subject}:${ref.id}:${ref.reference ?? ""}:${ref.preview ?? ""}`,
        ref,
      ]),
    ).values(),
  ];
  const denied = await withClientTransaction(client, { authorization: caller }, async () => {
    const result = await client.query(
      "SELECT clockgrove.deny_preview_promotion_credentials($1,$2,$3,$4,$5,$6::jsonb) AS denied",
      [
        branch.worldId,
        branch.timelineId,
        branch.spaceId,
        caller.worldMembershipId,
        promotionId,
        JSON.stringify(unique),
      ],
    );
    return (result.rows[0] as { denied: boolean }).denied;
  });
  // Commit audit evidence before returning the refusal to the caller.
  if (denied) throw new PreviewCredentialDenied();
}
