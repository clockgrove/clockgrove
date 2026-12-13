import { type BrowserScope, decodeBrowserScope, type SelectionPlant } from "./browser-protocol.js";
import { decodeOpaqueId, type ObjectId } from "./ids.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  literal,
  literalVersion,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

export interface EcologyObservation extends BrowserScope {
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly revision: string;
  readonly simulationTime: string;
  readonly weather: { readonly rainIntensity: number };
  readonly resources: readonly {
    readonly objectId: ObjectId;
    readonly kind: "food" | "water";
    readonly quantity: number;
  }[];
  readonly vegetation: readonly (SelectionPlant & { readonly objectId: ObjectId })[];
  readonly envelope:
    | { readonly status: "not_configured" }
    | {
        readonly status: "unavailable";
        readonly reason: "complete_window_measurements_unavailable";
      };
}

function decimal(value: unknown, path: string): string {
  const text = string(value, path);
  if (!/^(?:0|[1-9][0-9]*)$/u.test(text))
    throw new ContractDecodeError(path, "expected unsigned decimal");
  return text;
}
function basisPoints(value: unknown, path: string): number {
  const number = nonNegativeInteger(value, path);
  if (number > 10000) throw new ContractDecodeError(path, "expected basis points");
  return number;
}
function unique<T extends { readonly objectId: ObjectId }>(
  entries: readonly T[],
  path: string,
): readonly T[] {
  if (new Set(entries.map((entry) => entry.objectId)).size !== entries.length)
    throw new ContractDecodeError(path, "duplicate object");
  return entries;
}

export function decodeEcologyObservation(value: unknown): EcologyObservation {
  const v = record(value, "ecology");
  exactKeys(
    v,
    [
      "version",
      "privacyClass",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "revision",
      "simulationTime",
      "weather",
      "resources",
      "vegetation",
      "envelope",
    ],
    [],
    "ecology",
  );
  literalVersion(v.version, 1, "ecology.version");
  const scope = decodeBrowserScope({
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  });
  const weather = record(v.weather, "ecology.weather");
  exactKeys(weather, ["rainIntensity"], [], "ecology.weather");
  const envelope = record(v.envelope, "ecology.envelope");
  const status = literal(
    envelope.status,
    ["not_configured", "unavailable"],
    "ecology.envelope.status",
  );
  exactKeys(
    envelope,
    status === "unavailable" ? ["status", "reason"] : ["status"],
    [],
    "ecology.envelope",
  );
  return {
    version: 1,
    ...scope,
    privacyClass: literal(v.privacyClass, ["public_scene"], "ecology.privacyClass"),
    revision: decimal(v.revision, "ecology.revision"),
    simulationTime: decimal(v.simulationTime, "ecology.simulationTime"),
    weather: { rainIntensity: basisPoints(weather.rainIntensity, "ecology.weather.rainIntensity") },
    resources: unique(
      array(v.resources, "ecology.resources", (value, path) => {
        const row = record(value, path);
        exactKeys(row, ["objectId", "kind", "quantity"], [], path);
        return {
          objectId: decodeOpaqueId(row.objectId, "ObjectId", `${path}.objectId`),
          kind: literal(row.kind, ["food", "water"], `${path}.kind`),
          quantity: nonNegativeInteger(row.quantity, `${path}.quantity`),
        };
      }),
      "ecology.resources",
    ),
    vegetation: unique(
      array(v.vegetation, "ecology.vegetation", (value, path) => {
        const row = record(value, path);
        exactKeys(
          row,
          ["objectId", "stage", "growingMs", "wetness", "wetnessRemainder", "integratedAt"],
          [],
          path,
        );
        return {
          objectId: decodeOpaqueId(row.objectId, "ObjectId", `${path}.objectId`),
          stage: nonNegativeInteger(row.stage, `${path}.stage`),
          growingMs: decimal(row.growingMs, `${path}.growingMs`),
          wetness: basisPoints(row.wetness, `${path}.wetness`),
          wetnessRemainder: decimal(row.wetnessRemainder, `${path}.wetnessRemainder`),
          integratedAt: decimal(row.integratedAt, `${path}.integratedAt`),
        };
      }),
      "ecology.vegetation",
    ),
    envelope:
      status === "not_configured"
        ? { status }
        : {
            status,
            reason: literal(
              envelope.reason,
              ["complete_window_measurements_unavailable"],
              "ecology.envelope.reason",
            ),
          },
  };
}
