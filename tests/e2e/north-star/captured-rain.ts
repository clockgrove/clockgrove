import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { NativeWorldOwner } from "../../../apps/runtime/test/world-owner/native-harness.js";
import { decodeCanonicalNode } from "../../../packages/application/src/index.js";

/** A scripted capture, not a live weather feed. Arrival is real; only the report is scripted. */
export async function captureNorthStarRain(owner: NativeWorldOwner) {
  console.error("north-star: owner ready");
  const report = {
    schemaVersion: 1,
    adapterId: "fixture.weather-capture",
    sourceId: "fixture.weather-mast",
    observedAt: new Date().toISOString(),
    rainIntensity: 9000,
  };
  const raw = JSON.stringify(report);
  const receipt = await owner.request("/v1/runtime/ingestion/requests", {
    version: 1,
    ...owner.scope,
    targetSpaceIds: [owner.scope.spaceId],
    privacyClass: "conversation",
    authorityMode: "trusted-external-observation",
    retention: "durable",
    refresh: "none",
    clientRequestKey: "north-star-rain",
    source: { mediaType: "text/plain", contentBase64: Buffer.from(raw).toString("base64") },
  });
  console.error("north-star: receipt", receipt.status, receipt.body);
  expect(receipt.status, JSON.stringify(receipt.body)).toBe(202);
  const read = async () =>
    JSON.parse(
      await owner.sql(
        "SELECT json_build_object('state',state,'artifactId',artifact_id,'observation',observation,'interpretation',observation_interpretation)::text FROM clockgrove.ingestion_requests WHERE client_request_key='north-star-rain'",
      ),
    );
  await expect
    .poll(async () => {
      const record = await read();
      console.error("north-star: state", record, owner.logs());
      return record.state;
    })
    .toBe("available");
  const captured = await read();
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
    mapping: { policyRef: "fixture.captured-weather@1", simulationEpoch: "8640000000", rate: "1" },
  });
  const mapping = captured.observation.mapping;
  expect(BigInt(mapping.simulationTime)).toBe(
    8640000000n + BigInt(Date.parse(report.observedAt) - Date.parse("2026-01-01T00:00:00.000Z")),
  );
  expect(captured.interpretation).toMatchObject({
    observationId: captured.observation.observationId,
    principalId: "principal-runtime",
    status: "accepted",
  });
  const commandId = captured.interpretation.commandId;
  const event = JSON.parse(
    await owner.sql(
      `SELECT json_build_object('id',event_id,'physical',payload->'kernelEvent','principal',attribution->>'principalId')::text FROM clockgrove.events WHERE command_id='${commandId}' AND event_type='weather.changed'`,
    ),
  );
  expect(event.principal).toBe("principal-runtime");
  expect(decodeCanonicalNode(event.physical)).toMatchObject({ payload: { rainIntensity: 9000 } });
  const physical = decodeCanonicalNode(
    JSON.parse(await owner.sql("SELECT document::text FROM clockgrove.partition_states")),
  );
  expect(physical).toMatchObject({ state: { weather: { rainIntensity: 9000 } } });
  return { captureKind: "captured" as const, ...captured, weatherEventId: event.id };
}
