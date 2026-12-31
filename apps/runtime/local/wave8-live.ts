import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  type WorldCommandResult,
} from "@clockgrove/application";
import { decodeBrowserScope, decodeLivingScene } from "@clockgrove/contracts";
import type { RuntimeStateView } from "../src/inspector.js";
import { TEST_OWNER_PRINCIPAL } from "./hosted-fixture.js";
import type { LocalWorldReady } from "./world.js";
import { FIXTURE_PACK } from "./world-pack.js";

const station = "https://api.weather.gov/stations/KSEA";
const provider = `${station}/observations/latest`;
// One scene-sized response, two hourly reporting cycles and the cloud suite request deadline.
const bounds = { requests: 1, bytes: 64 * 1024, ageMs: 2 * 60 * 60 * 1000, timeoutMs: 30_000 };
type Target = Pick<LocalWorldReady, "origin" | "scope" | "owner">;

async function sample(response: Response, now: number) {
  assert(response.status === 200 && response.body, "Missing KSEA observation");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > bounds.bytes) {
      await reader.cancel();
      throw new Error("KSEA observation exceeds byte budget");
    }
    chunks.push(value);
  }
  const raw = Buffer.concat(chunks);
  const { properties } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  assert(properties?.station === station, "Wrong observation station");
  const { timestamp, presentWeather } = properties;
  assert(
    typeof timestamp === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|\+00:00)$/u.test(timestamp),
  );
  const observedAt = new Date(timestamp).toISOString();
  assert(observedAt.slice(0, 19) === timestamp.slice(0, 19));
  const ageMs = now - Date.parse(observedAt);
  assert(ageMs >= 0 && ageMs <= bounds.ageMs, "Observation outside freshness window");
  assert(Array.isArray(presentWeather));
  let rain = false;
  for (const entry of presentWeather) {
    assert(typeof entry?.weather === "string" && entry.weather.trim().length > 0);
    if (entry.weather === "rain" || entry.weather === "drizzle") rain = true;
  }
  return {
    provider,
    observedAt,
    ageMs,
    sha256: createHash("sha256").update(raw).digest("hex"),
    bytes,
    rain,
  };
}

async function applyWeather(
  { origin, scope: target, owner }: Target,
  report: Awaited<ReturnType<typeof sample>>,
) {
  const scope = decodeBrowserScope(target);
  async function post(route: string, body: object) {
    const response = await fetch(`${origin}/v1/runtime/${route}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(bounds.timeoutMs),
      headers: { authorization: `Bearer ${owner.credential}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, `${route} HTTP ${response.status}`);
    return response.json();
  }
  const state = decodeCanonicalNode(
    await post("runtime-state", { schemaVersion: 1, ...scope }),
  ) as RuntimeStateView;
  const { routingEpoch, projectionRevision } = state.placement.value;
  const commandId = `wave8-weather-${report.sha256}-${projectionRevision}`;
  // The fixture's wet segment is 5000 basis points. The station reports conditions, not intensity.
  const rainIntensity = report.rain ? 5000 : 0;
  const result = decodeCanonicalNode(
    await post("commands", {
      schemaVersion: 1,
      ...scope,
      routingEpoch: String(routingEpoch),
      authorityEpoch: String(routingEpoch),
      command: encodeCanonicalNode({
        schemaVersion: 1,
        commandId,
        type: "world.weather.set",
        target: {
          version: 1,
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          timelineId: scope.timelineId,
          kind: "world",
          id: scope.worldId,
        },
        expected: { partitionRevision: projectionRevision },
        issuedAt: new Date().toISOString(),
        context: { version: 1, correlationId: commandId, requestId: commandId },
        attribution: { effectiveActorId: owner.principalId, causalRootActionId: commandId },
        payload: { schemaVersion: 2, rainIntensity },
      }),
    }),
  ) as WorldCommandResult;
  assert(
    result.commandId === commandId &&
      result.outcome === "committed" &&
      result.value.status === "committed",
  );
  const { simulationTime, revision } = result.value;
  assert.match(simulationTime, /^(?:0|[1-9]\d*)$/u);
  assert.match(revision, /^(?:0|[1-9]\d*)$/u);
  const scene = decodeLivingScene(await post("scene", { version: 1, ...scope }));
  assert.equal(scene.weather.rainIntensity, rainIntensity);
  return {
    ...report,
    bounds,
    grant: "runtime:world-command",
    timeMapping: "at command commit",
    principalId: owner.principalId,
    commandId,
    simulationTime,
    revision,
    outcome: result.outcome,
    rainIntensity: scene.weather.rainIntensity,
  };
}

/** Take exactly one public sample for the staging fixture owner. */
export async function hostedObservation({
  origin,
  scope,
  token,
}: Pick<Target, "origin" | "scope"> & { token: string }) {
  assert.equal(origin, "https://staging.clockgrove.dev");
  const response = await fetch(provider, {
    headers: {
      accept: "application/geo+json",
      "user-agent": "clockgrove-wave8 (https://clockgrove.dev)",
    },
    redirect: "error",
    signal: AbortSignal.timeout(bounds.timeoutMs),
  });
  const report = await sample(response, Date.now());
  return applyWeather(
    { origin, scope, owner: { principalId: TEST_OWNER_PRINCIPAL, credential: token } },
    report,
  );
}

/** Use a fixed report and clock locally, without contacting the station. */
export async function localObservation() {
  const timestamp = "2026-01-01T00:00:00+00:00";
  const report = await sample(
    Response.json({ properties: { station, timestamp, presentWeather: [{ weather: "rain" }] } }),
    Date.parse(timestamp),
  );
  const { runLocalWorld } = await import("./world.js");
  const ready = Promise.withResolvers<LocalWorldReady>();
  const stop = Promise.withResolvers<void>();
  const running = runLocalWorld(
    {
      pack: FIXTURE_PACK,
      port: 0,
      requestsPerMinute: 10_000,
      sessionMs: 3 * bounds.timeoutMs,
      onRuntimeLog: () => {},
    },
    ready.resolve,
    stop.promise,
  );
  try {
    const world = await Promise.race([ready.promise, running]);
    assert(world);
    return await applyWeather(world, report);
  } finally {
    stop.resolve();
    await running;
  }
}
