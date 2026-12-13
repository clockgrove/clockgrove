import "../../../simulator/cli/typescript-hooks.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const HORIZON = 365;
// Qualification decision: 100-day arrivals overlap the observed 116-day routine span.
const ARRIVALS = Object.freeze([100, 200, 300]);
// Qualification decision: each three-plan route has fifteen minutes, below the outer 30-minute
// command recorder deadline. The collector checks before and after every kernel call.
const ROUTE_TIMEOUT_MS = 15 * 60_000;

export async function qualifyScenarioYear(directory, { horizonDays = HORIZON } = {}) {
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > HORIZON)
    throw new Error("Scenario soak horizon must be 1..365 days");
  const arrivals = ARRIVALS.filter((day) => day < horizonDays);
  const { readPackDirectory, sdkSource } = await import("../../../simulator/cli/pack-source.ts");
  const { createSimulatorPackPorts } = await import("../../../simulator/src/index.ts");
  const { buildWorldPack } = await import("../../../world-pack-sdk/src/index.ts");
  const { validateSoakReport } = await import("./report.mjs");
  const { runScenarioSoak, SCENARIO_SOAK_MEASURES } = await import("./scenario.mjs");
  await mkdir(directory, { recursive: true });
  assert.equal((await readdir(directory)).length, 0, "qualification output must be empty");
  const source = sdkSource(
    await readPackDirectory(
      new URL("../../../../worlds/fixture/reference/", import.meta.url).pathname,
    ),
  );
  const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
  const built = await buildWorldPack(source, createSimulatorPackPorts({ sha256 }));
  assert.equal(built.ok, true, "fixture pack must build");
  // Same independent ceilings as scenario.journey.test.mjs: 100k operations/day, -1MB..100MB
  // canonical growth/day, 600s per ending-day mode call and fixture population cap4.
  const envelopes = Object.fromEntries(
    SCENARIO_SOAK_MEASURES.map((measure) => [
      measure,
      measure.endsWith("Growth")
        ? { minimum: -1_000_000, maximum: 100_000_000 }
        : measure.endsWith("Duration")
          ? { minimum: 0, maximum: 600_000 }
          : { minimum: 0, maximum: 100_000 },
    ]),
  );
  envelopes.population = { minimum: 0, maximum: 4 };
  envelopes.actorActivations.minimum = 1;
  for (const measure of ["unmetNeeds", "shelterUse"])
    envelopes[measure] = { minimum: 0, maximum: 10000 };
  envelopes.modelCalls = envelopes.toolCalls = { minimum: 0, maximum: 0 };
  const manifest = {
    kind: "clockgrove.scenario-year-qualification",
    horizonDays,
    artifact: built.value.artifact,
    residentArrivalDays: arrivals,
    routes: [],
    status: "running",
  };
  try {
    for (const route of ["off", "scripted"]) {
      const started = performance.now();
      const result = await runScenarioSoak({
        artifact: built.value.artifact,
        source,
        route,
        horizonDays,
        envelopes,
        residentArrivalDays: arrivals,
        timeoutMs: ROUTE_TIMEOUT_MS,
      });
      await writeFile(resolve(directory, `${route}.json`), `${JSON.stringify(result, null, 2)}\n`);
      const report = validateSoakReport(result.report);
      assert.equal(report.status, "passed", `${route}: ${JSON.stringify(report.breaches)}`);
      assert.equal(result.dailyRoutineActivations.length, horizonDays);
      assert.ok(
        result.dailyRoutineActivations.every((count) => count > 0),
        `${route}: routines stopped`,
      );
      assert.deepEqual(
        result.workload.arrivals.map((arrival) => arrival.id),
        arrivals.map((day) => `soak.resident-${day}`),
      );
      assert.ok(
        result.workload.arrivals.every(
          (arrival) =>
            arrival.routineDecisions > 0 &&
            arrival.routineDueAt === arrival.at &&
            arrival.principalId === "soak-author" &&
            arrival.worldMembershipId === "soak-author-membership",
        ),
        `${route}: arrivals lack attributed routine execution`,
      );
      assert.deepEqual(
        result.equivalence.map((run) => run.name),
        ["main", "catch-up", "fast-forward"],
      );
      assert.ok(
        result.equivalence.every((run) => run.replay && run.hash === result.equivalence[0].hash),
      );
      for (const measure of SCENARIO_SOAK_MEASURES) {
        const samples = report.samples.filter((sample) => sample.measure === measure);
        for (const [kind, count] of [
          ["day", horizonDays],
          ["month", Math.ceil(horizonDays / 30)],
          ["year", 1],
        ])
          assert.deepEqual(
            samples
              .filter((sample) => sample.period.kind === kind)
              .map((sample) => sample.period.index),
            Array.from({ length: count }, (_, index) => index + 1),
            `${route}: ${measure} ${kind} coverage`,
          );
      }
      if (route === "off") assert.deepEqual(result.scriptedInputsUsed, []);
      else if (horizonDays >= 2) {
        assert.ok(result.scriptedInputsUsed.includes("scripted:keeper-snack-memory-1"));
        if (horizonDays >= 3)
          assert.ok(result.scriptedInputsUsed.includes("scripted:dependent-learned-snack"));
      }
      manifest.routes.push({
        route,
        report: `${route}.json`,
        status: report.status,
        durationMs: performance.now() - started,
        equivalence: result.equivalence,
      });
    }
    manifest.status = "passed";
  } catch (error) {
    manifest.status = "failed";
    manifest.error = String(error);
    throw error;
  } finally {
    await writeFile(resolve(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return manifest;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length !== 0)
    throw new Error("usage: scenario-year.mjs <empty-output-directory>");
  await qualifyScenarioYear(resolve(directory));
}
