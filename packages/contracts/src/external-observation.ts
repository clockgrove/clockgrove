import { type ArtifactId, type CommandId, decodeOpaqueId, type PrincipalId } from "./ids.js";
import {
  ContractDecodeError,
  exactKeys,
  literal,
  literalVersion,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

export const EXTERNAL_OBSERVATION_POLICY_TYPE = "clockgrove.external-observation-policy";

export interface ExternalObservationPolicy {
  readonly type: typeof EXTERNAL_OBSERVATION_POLICY_TYPE;
  readonly schemaVersion: 1;
  readonly adapterId: string;
  readonly adapterVersion: 1;
  readonly sourceId: string;
  readonly principalId: PrincipalId;
  readonly maxAgeMs: number;
  readonly timeMapping: "pack-clock";
  /** A public-scene reading an authored preview actor may inspect from this immutable pack. */
  readonly previewCapture?: {
    readonly spaceId: string;
    readonly actorId: string;
    readonly report: CapturedWeatherReport;
  };
}

export function decodeExternalObservationPolicy(value: unknown): ExternalObservationPolicy {
  const path = "externalObservationPolicy";
  const input = record(value, path);
  exactKeys(
    input,
    [
      "type",
      "schemaVersion",
      "adapterId",
      "adapterVersion",
      "sourceId",
      "principalId",
      "maxAgeMs",
      "timeMapping",
    ],
    ["previewCapture"],
    path,
  );
  literalVersion(input.schemaVersion, 1, `${path}.schemaVersion`);
  literalVersion(input.adapterVersion, 1, `${path}.adapterVersion`);
  let previewCapture: ExternalObservationPolicy["previewCapture"];
  if (input.previewCapture !== undefined) {
    const capture = record(input.previewCapture, "previewCapture");
    exactKeys(capture, ["spaceId", "actorId", "report"], [], "previewCapture");
    const report = decodeCapturedWeatherReport(capture.report);
    if (report.sourceId !== input.sourceId || report.adapterId !== input.adapterId)
      throw new ContractDecodeError(
        "previewCapture.report",
        "capture must match the declared adapter and source",
      );
    previewCapture = {
      spaceId: decodeOpaqueId(capture.spaceId, "SpaceId"),
      actorId: decodeOpaqueId(capture.actorId, "ObjectId"),
      report,
    };
  }
  return {
    ...(previewCapture ? { previewCapture } : {}),
    type: literal(input.type, [EXTERNAL_OBSERVATION_POLICY_TYPE], `${path}.type`),
    schemaVersion: 1,
    adapterVersion: 1,
    adapterId: decodeOpaqueId(input.adapterId, "ExternalAdapterId"),
    sourceId: decodeOpaqueId(input.sourceId, "ExternalSourceId"),
    principalId: decodeOpaqueId(input.principalId, "PrincipalId"),
    maxAgeMs: nonNegativeInteger(input.maxAgeMs, `${path}.maxAgeMs`),
    timeMapping: literal(input.timeMapping, ["pack-clock"], `${path}.timeMapping`),
  };
}

function utcInstant(value: unknown, path: string): string {
  const instant = string(value, path);
  const milliseconds = Date.parse(instant);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== instant)
    throw new ContractDecodeError(path, "expected a UTC ISO instant with millisecond precision");
  return instant;
}

function rainIntensity(value: unknown, path: string): number {
  const rain = nonNegativeInteger(value, path);
  if (rain > 10_000) throw new ContractDecodeError(path, "expected rain intensity from 0 to 10000");
  return rain;
}

/** The exact identity and arguments of a captured weather read. */
export function decodeCapturedWeatherRead(value: unknown) {
  const path = "capturedWeather";
  const input = record(value, path);
  exactKeys(input, ["adapterId", "sourceId", "observedAt"], [], path);
  return {
    adapterId: decodeOpaqueId(input.adapterId, "ExternalAdapterId"),
    sourceId: decodeOpaqueId(input.sourceId, "ExternalSourceId"),
    observedAt: utcInstant(input.observedAt, `${path}.observedAt`),
  };
}

export interface CapturedWeatherReport {
  readonly schemaVersion: 1;
  readonly adapterId: string;
  readonly sourceId: string;
  readonly observedAt: string;
  readonly rainIntensity: number;
}

export function decodeCapturedWeatherReport(value: unknown): CapturedWeatherReport {
  const path = "capturedWeatherReport";
  const input = record(value, path);
  exactKeys(
    input,
    ["schemaVersion", "adapterId", "sourceId", "observedAt", "rainIntensity"],
    [],
    path,
  );
  literalVersion(input.schemaVersion, 1, `${path}.schemaVersion`);
  return {
    schemaVersion: 1,
    adapterId: decodeOpaqueId(input.adapterId, "ExternalAdapterId"),
    sourceId: decodeOpaqueId(input.sourceId, "ExternalSourceId"),
    observedAt: utcInstant(input.observedAt, `${path}.observedAt`),
    rainIntensity: rainIntensity(input.rainIntensity, `${path}.rainIntensity`),
  };
}

export interface RecordedExternalObservation {
  readonly observationId: string;
  readonly rawArtifactId: ArtifactId;
  readonly rawSha256: string;
  readonly kind: "rain-intensity";
  readonly value: number;
  readonly unit: "basis-points";
  readonly observedAt: string;
  readonly arrivedAt: string;
  readonly adapterId: string;
  readonly adapterVersion: 1;
  readonly sourceId: string;
  readonly freshness: "fresh" | "stale";
  readonly maxAgeMs: number;
  readonly mapping: {
    readonly kind: "pack-clock";
    readonly packDigest: string;
    readonly policyRef: string;
    readonly clockRef: string;
    readonly wallEpoch: string;
    readonly simulationEpoch: string;
    readonly rate: string;
    readonly simulationTime: string;
  };
}

function hexDigest(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value))
    throw new ContractDecodeError(path, "expected a lowercase SHA-256 digest");
  return value;
}

function decimal(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(value))
    throw new ContractDecodeError(path, "expected a non-negative decimal string");
  return value;
}

export function decodeRecordedExternalObservation(value: unknown): RecordedExternalObservation {
  const path = "externalObservation";
  const input = record(value, path);
  exactKeys(
    input,
    [
      "observationId",
      "rawArtifactId",
      "rawSha256",
      "kind",
      "value",
      "unit",
      "observedAt",
      "arrivedAt",
      "adapterId",
      "adapterVersion",
      "sourceId",
      "freshness",
      "maxAgeMs",
      "mapping",
    ],
    [],
    path,
  );
  literalVersion(input.adapterVersion, 1, `${path}.adapterVersion`);
  const mapping = record(input.mapping, `${path}.mapping`);
  exactKeys(
    mapping,
    [
      "kind",
      "packDigest",
      "policyRef",
      "clockRef",
      "wallEpoch",
      "simulationEpoch",
      "rate",
      "simulationTime",
    ],
    [],
    `${path}.mapping`,
  );
  return {
    observationId: hexDigest(input.observationId, `${path}.observationId`),
    rawArtifactId: decodeOpaqueId(input.rawArtifactId, "ArtifactId"),
    rawSha256: hexDigest(input.rawSha256, `${path}.rawSha256`),
    kind: literal(input.kind, ["rain-intensity"], `${path}.kind`),
    value: rainIntensity(input.value, `${path}.value`),
    unit: literal(input.unit, ["basis-points"], `${path}.unit`),
    observedAt: utcInstant(input.observedAt, `${path}.observedAt`),
    arrivedAt: utcInstant(input.arrivedAt, `${path}.arrivedAt`),
    adapterId: decodeOpaqueId(input.adapterId, "ExternalAdapterId"),
    adapterVersion: 1,
    sourceId: decodeOpaqueId(input.sourceId, "ExternalSourceId"),
    freshness: literal(input.freshness, ["fresh", "stale"], `${path}.freshness`),
    maxAgeMs: nonNegativeInteger(input.maxAgeMs, `${path}.maxAgeMs`),
    mapping: {
      kind: literal(mapping.kind, ["pack-clock"], `${path}.mapping.kind`),
      packDigest: hexDigest(mapping.packDigest, `${path}.mapping.packDigest`),
      policyRef: string(mapping.policyRef, `${path}.mapping.policyRef`),
      clockRef: string(mapping.clockRef, `${path}.mapping.clockRef`),
      wallEpoch: string(mapping.wallEpoch, `${path}.mapping.wallEpoch`),
      simulationEpoch: decimal(mapping.simulationEpoch, `${path}.mapping.simulationEpoch`),
      rate: decimal(mapping.rate, `${path}.mapping.rate`),
      simulationTime: decimal(mapping.simulationTime, `${path}.mapping.simulationTime`),
    },
  };
}

export type ExternalObservationInterpretation = {
  readonly observationId: string;
  readonly principalId: PrincipalId;
} & (
  | { readonly status: "stale" }
  | { readonly status: "accepted"; readonly commandId: CommandId }
  | { readonly status: "refused"; readonly commandId: CommandId; readonly reason: string }
);

export function decodeExternalObservationInterpretation(
  value: unknown,
): ExternalObservationInterpretation {
  const path = "externalObservationInterpretation";
  const input = record(value, path);
  const status = literal(input.status, ["stale", "accepted", "refused"], `${path}.status`);
  exactKeys(
    input,
    [
      "observationId",
      "principalId",
      "status",
      ...(status === "stale" ? [] : ["commandId"]),
      ...(status === "refused" ? ["reason"] : []),
    ],
    [],
    path,
  );
  const identity = {
    observationId: hexDigest(input.observationId, `${path}.observationId`),
    principalId: decodeOpaqueId(input.principalId, "PrincipalId"),
  };
  if (status === "stale") return { ...identity, status };
  const commandId = decodeOpaqueId(input.commandId, "CommandId");
  if (status === "accepted") return { ...identity, status, commandId };
  return { ...identity, status, commandId, reason: string(input.reason, `${path}.reason`) };
}
