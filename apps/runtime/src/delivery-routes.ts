import {
  type DeliveryTarget,
  type GovernedDeliveryPort,
  validateDeliveryConsent,
} from "@clockgrove/application";
import {
  ContractDecodeError,
  type DeliveryConsent,
  decodeBrowserScope,
  MAX_ID_OCTETS,
} from "@clockgrove/contracts";

export type DeliveryStores = <T>(
  operation: (store: GovernedDeliveryPort) => Promise<T>,
) => Promise<T>;

function record(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ContractDecodeError("delivery", "expected object");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== names.length || names.some((name) => !Object.hasOwn(row, name)))
    throw new ContractDecodeError("delivery", "unexpected fields");
  return row;
}

function id(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    new TextEncoder().encode(value).length > MAX_ID_OCTETS
  )
    throw new ContractDecodeError("delivery", "invalid identifier");
  return value;
}

const targetFields = [
  "version",
  "tenantId",
  "worldId",
  "timelineId",
  "spaceId",
  "actorId",
  "sessionId",
];

function deliveryTarget(body: Record<string, unknown>): DeliveryTarget {
  if (body.version !== 1) throw new ContractDecodeError("delivery.version", "expected 1");
  const { tenantId, worldId, timelineId, spaceId } = body;
  return {
    scope: decodeBrowserScope({ tenantId, worldId, timelineId, spaceId }),
    actorId: id(body.actorId),
    sessionId: id(body.sessionId),
  };
}

export function previewInboxCall(value: unknown) {
  const body = record(value, [...targetFields, "after"]);
  return { target: deliveryTarget(body), after: body.after === null ? null : id(body.after) };
}

export function deliveryConsentCall(value: unknown): {
  readonly target: DeliveryTarget;
  readonly consent: Omit<DeliveryConsent, "version" | "reservedUnits">;
} {
  const body = record(value, [...targetFields, "consent"]);
  const target = deliveryTarget(body);
  const consent = record(body.consent, ["enabled", "timezone", "quietHours", "budgetLimit"]);
  if (consent.quietHours !== null) record(consent.quietHours, ["startMinute", "endMinute"]);
  const input = consent as unknown as Omit<DeliveryConsent, "version" | "reservedUnits">;
  validateDeliveryConsent(input);
  return {
    target,
    consent: input,
  };
}
