import { createHash } from "node:crypto";
import {
  decodeExternalObservationInterpretation,
  decodeRecordedExternalObservation,
} from "@clockgrove/contracts";
import { expect } from "vitest";
import { decodeStored, storedState } from "../../../apps/runtime/test/stored-state.js";
import type { NativeWorldOwner } from "../../../apps/runtime/test/world-owner/native-harness.js";
import { readEvidence } from "../../../apps/runtime/test/world-owner/north-star-reads.js";
import { decodeCanonicalNode } from "../../../packages/application/src/index.js";

/** A scripted capture, not a live weather feed. Arrival is real; only the report is scripted. */
export async function captureNorthStarRain(
  owner: NativeWorldOwner,
  simulationEpoch = 8640000000n,
  retryWorkflow = false,
) {
  const fault = (op: "arm" | "inspect" | "clear") =>
    owner.request("/test/ingestion-retry", { scope: owner.scope, op });
  const effects = async () => {
    const rows = await owner.sql(`SELECT jsonb_build_object(
      'intents',(SELECT jsonb_agg(to_jsonb(e) ORDER BY effect_id) FROM clockgrove.effect_intents e),
      'attempts',(SELECT jsonb_agg(to_jsonb(a) ORDER BY effect_id) FROM clockgrove.effect_attempts a)
    )::text`);
    const response = await fetch(`${process.env.NATIVE_RESEARCH_ORIGIN}/count`);
    expect(response.status).toBe(200);
    return { rows: JSON.parse(rows) as unknown, providerCalls: await response.text() };
  };
  const effectsBefore = retryWorkflow ? await effects() : undefined;
  if (retryWorkflow) expect(await fault("arm")).toEqual({ status: 200, body: { armed: true } });
  const report = {
    schemaVersion: 1,
    adapterId: "fixture.weather-capture",
    sourceId: "fixture.weather-mast",
    observedAt: new Date().toISOString(),
    rainIntensity: 9000,
  };
  const raw = JSON.stringify(report);
  let workflowRetry:
    | { requestId: string; failures: number; retries: number; status: string }
    | undefined;
  try {
    const receipt = await owner.request("/v1/runtime/ingestion/requests", {
      version: 1,
      ...owner.scope,
      targetSpaceIds: [owner.scope.spaceId],
      privacyClass: "operator_evidence",
      authorityMode: "trusted-external-observation",
      retention: "durable",
      refresh: "none",
      clientRequestKey: "north-star-rain",
      source: { mediaType: "text/plain", contentBase64: Buffer.from(raw).toString("base64") },
    });
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(202);
    await expect
      .poll(() =>
        owner.sql(
          "SELECT state FROM clockgrove.ingestion_requests WHERE client_request_key='north-star-rain'",
        ),
      )
      .toBe("available");
    if (retryWorkflow) {
      const requestId = (receipt.body as { requestId: string }).requestId;
      await expect
        .poll(async () => (await fault("inspect")).body)
        .toEqual({
          requestId,
          failures: 1,
          retries: 1,
          policyAttempts: 2,
          policyStep: "ingestion-policy-v1-0",
          retryState: "policy_validated",
          status: "complete",
        });
      expect(await effects()).toEqual(effectsBefore);
      workflowRetry = { requestId, failures: 1, retries: 1, status: "complete" };
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.ingestion_events WHERE request_id='${requestId}' AND to_state='policy_validated'`,
        ),
      ).toBe("1");
    }
  } finally {
    if (retryWorkflow)
      expect(await fault("clear")).toEqual({ status: 200, body: { cleared: true } });
  }
  const { tenantId, worldId, timelineId, spaceId } = owner.scope;
  const row = (await readEvidence(
    owner,
    "submitter",
    async (client) =>
      (
        await client.query(
          `SELECT artifact_id AS "artifactId", observation, observation_interpretation AS interpretation
       FROM clockgrove.ingestion_requests WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
       AND client_request_key='north-star-rain' AND state='available'`,
          [tenantId, worldId, timelineId, spaceId],
        )
      ).rows[0],
  )) as { artifactId: string; observation: unknown; interpretation: unknown };
  const interpretation = decodeExternalObservationInterpretation(row.interpretation);
  if (interpretation.status !== "accepted") throw new Error(interpretation.status);
  const captured = {
    artifactId: row.artifactId,
    observation: decodeRecordedExternalObservation(row.observation),
    interpretation,
  };
  expect(captured.observation).toMatchObject({
    rawArtifactId: captured.artifactId,
    rawSha256: createHash("sha256").update(raw).digest("hex"),
    kind: "rain-intensity",
    value: 9000,
    unit: "basis-points",
    observedAt: report.observedAt,
    adapterId: report.adapterId,
    adapterVersion: 1,
    sourceId: report.sourceId,
    freshness: "fresh",
    mapping: {
      policyRef: "fixture.captured-weather@1",
      simulationEpoch: simulationEpoch.toString(),
      rate: "1",
    },
  });
  const mapping = captured.observation.mapping;
  expect(BigInt(mapping.simulationTime)).toBe(
    simulationEpoch +
      BigInt(Date.parse(report.observedAt) - Date.parse("2026-01-01T00:00:00.000Z")),
  );
  expect(captured.interpretation).toMatchObject({
    observationId: captured.observation.observationId,
    principalId: "principal-runtime",
    status: "accepted",
  });
  const commandId = captured.interpretation.commandId;
  const event = (await readEvidence(
    owner,
    "world",
    async (client) =>
      (
        await client.query(
          `SELECT event_id AS id, payload->'kernelEvent' AS physical, attribution->>'principalId' AS principal FROM clockgrove.events
  WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND command_id=$4 AND event_type='weather.changed'`,
          [tenantId, worldId, timelineId, commandId],
        )
      ).rows[0],
  )) as { id: string; physical: unknown; principal: string };
  expect(event.principal).toBe("principal-runtime");
  expect(decodeCanonicalNode(event.physical)).toMatchObject({ payload: { rainIntensity: 9000 } });
  const physical = decodeStored(
    JSON.parse(await owner.sql(`SELECT ${storedState()}::text FROM clockgrove.partition_states`)),
  );
  expect(physical).toMatchObject({ state: { weather: { rainIntensity: 9000 } } });
  return { captureKind: "captured" as const, ...captured, weatherEventId: event.id, workflowRetry };
}
