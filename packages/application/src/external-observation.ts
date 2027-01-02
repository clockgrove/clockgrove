import {
  type CommandId,
  ContractDecodeError,
  decodeCapturedWeatherReport,
  decodeOpaqueId,
  type ExternalObservationInterpretation,
  type ExternalObservationPolicy,
  type RecordedExternalObservation,
} from "@clockgrove/contracts";
import { SPATIAL_MAX_TIME } from "@clockgrove/domain";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { TRUSTED_ID_PREFIX } from "./authority-decision.js";
import type { IngestionRequestRecord } from "./ingestion.js";
import type { RuntimeAuthorizationContext } from "./persistence.js";
import type { decodeGenesisClockPolicy } from "./timeline-clock.js";

export interface InstalledObservationPolicy {
  readonly policy: ExternalObservationPolicy;
  readonly clock: ReturnType<typeof decodeGenesisClockPolicy>;
  readonly policyRef: string;
  readonly clockRef: string;
  readonly packDigest: string;
}

export interface ExternalObservationPorts {
  readonly policy: (
    authorization: RuntimeAuthorizationContext,
    scope: IngestionRequestRecord,
  ) => Promise<InstalledObservationPolicy | undefined>;
  /** Applies the adapter's proposal via the ordinary command owner. A retry sees its receipt. */
  readonly propose: (
    record: IngestionRequestRecord,
    observation: RecordedExternalObservation,
    commandId: CommandId,
  ) => Promise<{ readonly refused: string } | { readonly accepted: true }>;
}

/** The report has two IDs, one instant, one integer and its version. */
const MAX_CAPTURED_REPORT_BYTES = 4096;

export async function normalizeCapturedObservation(
  ports: ExternalObservationPorts,
  authorization: RuntimeAuthorizationContext,
  record: IngestionRequestRecord,
  bytes: Uint8Array,
): Promise<RecordedExternalObservation> {
  const bad = (message: string) => new ContractDecodeError("capturedWeatherReport", message);
  if (record.mediaType !== "text/plain" || bytes.length > MAX_CAPTURED_REPORT_BYTES)
    throw bad("expected a plain-text JSON report of at most 4096 bytes");
  if (record.artifactId === undefined) throw bad("no captured artifact");
  const report = decodeCapturedWeatherReport(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const installed = await ports.policy(authorization, record);
  if (
    installed === undefined ||
    installed.policy.adapterId !== report.adapterId ||
    installed.policy.sourceId !== report.sourceId ||
    installed.policy.principalId !== record.principalId
  )
    throw bad("the installed adapter does not admit this source and requesting principal");

  const { policy, clock } = installed;
  const observedAt = BigInt(Date.parse(report.observedAt));
  const age = BigInt(Date.parse(record.arrivedAt)) - observedAt;
  if (age < 0n) throw bad("observation is later than request arrival");
  const rate = BigInt(clock.simulationMillisecondsPerWallMillisecond);
  const projected = clock.epoch + (observedAt - BigInt(Date.parse(clock.wallEpoch))) * rate;
  const simulationTime =
    projected < 0n ? 0n : projected > SPATIAL_MAX_TIME ? SPATIAL_MAX_TIME : projected;

  const observationId = sha256Hex(
    canonicalBytes([report.adapterId, report.sourceId, report.observedAt, record.sourceSha256]),
  );
  return {
    observationId,
    rawArtifactId: record.artifactId,
    rawSha256: record.sourceSha256,
    kind: "rain-intensity",
    value: report.rainIntensity,
    unit: "basis-points",
    observedAt: report.observedAt,
    arrivedAt: record.arrivedAt,
    adapterId: policy.adapterId,
    adapterVersion: policy.adapterVersion,
    sourceId: policy.sourceId,
    freshness: age > BigInt(policy.maxAgeMs) ? "stale" : "fresh",
    maxAgeMs: policy.maxAgeMs,
    mapping: {
      kind: policy.timeMapping,
      packDigest: installed.packDigest,
      policyRef: installed.policyRef,
      clockRef: installed.clockRef,
      wallEpoch: clock.wallEpoch,
      simulationEpoch: clock.epoch.toString(),
      rate: rate.toString(),
      simulationTime: simulationTime.toString(),
    },
  };
}

export async function interpretObservation(
  ports: ExternalObservationPorts,
  record: IngestionRequestRecord,
  observation: RecordedExternalObservation,
): Promise<ExternalObservationInterpretation> {
  const { observationId } = observation;
  const identity = { observationId, principalId: record.principalId };
  if (observation.freshness === "stale") return { ...identity, status: "stale" };
  const intent = sha256Hex(
    canonicalBytes([
      record.tenantId,
      record.worldId,
      record.timelineId,
      record.spaceId,
      observationId,
    ]),
  );
  const commandId = decodeOpaqueId(`${TRUSTED_ID_PREFIX}observation:${intent}`, "CommandId");
  const result = await ports.propose(record, observation, commandId);
  return "refused" in result
    ? { ...identity, status: "refused", commandId, reason: result.refused }
    : { ...identity, status: "accepted", commandId };
}
