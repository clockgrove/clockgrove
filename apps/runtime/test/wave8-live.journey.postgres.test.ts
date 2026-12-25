// test-tier: 1
// test-seconds: 10
// test-claim: A captured weather observation reaches the fixture scene through owner HTTP with no
//   live credit.
// test-reason: A real-stack journey through the local Worker, PostgreSQL command history and scene
//   projection.

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("applies captured KSEA rain through owner HTTP without claiming a live sample", async () => {
  const env = { ...process.env };
  delete env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  const candidate = "a".repeat(40);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { wave8Observation } from "./scripts/ci/wave8-observation.mjs";
      console.log(JSON.stringify(await wave8Observation({ candidate: "${candidate}", deploy: null })));
    `,
    ],
    { cwd: path.resolve(import.meta.dirname, "../../.."), env },
  );
  const digest = "8a13a9ee518d3272ea101f8210dae5137d015b39e414d1ad6689d220ae97aa07";
  expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")).toEqual({
    name: "observation",
    candidate,
    deploy: null,
    status: "hosted only",
    provider: "https://api.weather.gov/stations/KSEA/observations/latest",
    observedAt: "2026-01-01T00:00:00.000Z",
    ageMs: 0,
    requests: 0,
    bytes: 144,
    sha256: digest,
    bounds: { requests: 1, bytes: 65536, ageMs: 7200000, timeoutMs: 30000 },
    grant: "runtime:world-command",
    timeMapping: "at command commit",
    principalId: "principal-runtime",
    commandId: `wave8-weather-${digest}-0`,
    simulationTime: "8640000000",
    revision: "1",
    outcome: "committed",
    rain: true,
    rainIntensity: 5000,
  });
});
