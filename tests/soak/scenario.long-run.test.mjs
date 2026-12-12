import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { readPackDirectory, sdkSource } from "../../packages/simulator/cli/pack-source.ts";
import { createSimulatorPackPorts } from "../../packages/simulator/src/index.ts";
import { validateSoakReport } from "../../packages/testkit/src/soak/report.mjs";
import {
  runScenarioSoak,
  SCENARIO_SOAK_MEASURES,
} from "../../packages/testkit/src/soak/scenario.mjs";
import { buildWorldPack } from "../../packages/world-pack-sdk/src/index.ts";

// Qualification decisions, independent of measured output: 100k operations/day is a runaway
// scheduler tripwire (the scenario command maxEvents ceiling is also 100k). 100MB canonical
// growth/day bounds sustained evidence growth; a 1MB negative delta permits state compaction.
// 600s charged to one day permits a whole-year aggregate call (existing reference budget 259s).
// These are conservative fixture regression guards, not hosted capacity or cost guarantees.
// Four living actors follows fixture lifecycle maxPopulation; need/shelter ratios are basis points.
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
for (const measure of ["unmetNeeds", "shelterUse"])
  envelopes[measure] = { minimum: 0, maximum: 10000 };
envelopes.modelCalls = envelopes.toolCalls = { minimum: 0, maximum: 0 };

// Six year-long engine plans (two routes, three execution modes); nightly only. The 30-minute
// ceiling permits the existing reference year budget (~259 s) six times, including observation.
test("fixture scenario year records bounded periods, model-off routines and scripted evidence with catch-up equivalence", async () => {
  const directory = new URL("../../worlds/fixture/reference/", import.meta.url).pathname;
  const source = sdkSource(await readPackDirectory(directory));
  const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
  const built = await buildWorldPack(source, createSimulatorPackPorts({ sha256 }));
  expect(built.ok).toBe(true);
  const schema = JSON.parse(
    await readFile(new URL("../../schemas/soak-report.schema.json", import.meta.url), "utf8"),
  );
  expect(SCENARIO_SOAK_MEASURES).toEqual(schema.$defs.sample.properties.measure.enum);
  for (const route of ["off", "scripted"]) {
    const result = await runScenarioSoak({
      artifact: built.value.artifact,
      source,
      route,
      horizonDays: 365,
      envelopes,
    });
    const report = validateSoakReport(JSON.parse(JSON.stringify(result.report)));
    expect(report.status).toBe("passed");
    expect(report.breaches).toEqual([]);
    expect(report.samples).toHaveLength(379 * 18);
    const sample = (measure, kind, index) =>
      report.samples.find(
        (entry) =>
          entry.measure === measure && entry.period.kind === kind && entry.period.index === index,
      ).value;
    // The three authored needs actors are alive on day 1, before any birth or death boundary.
    expect(sample("population", "day", 1)).toBe(3);
    // Rules are off: one independently identified advance command for each daily live chunk.
    expect(sample("commands", "year", 1)).toBe(365);
    expect(sample("events", "day", 1)).toBeGreaterThan(0);
    expect(sample("schedules", "day", 1)).toBeGreaterThan(0);
    expect(sample("eventGrowth", "year", 1)).toBeGreaterThan(sample("events", "year", 1));
    expect(sample("catchUpDuration", "year", 1)).toBeGreaterThan(0);
    expect(sample("fastForwardDuration", "year", 1)).toBeGreaterThan(0);
    expect(sample("modelCalls", "year", 1)).toBe(0);
    expect(sample("toolCalls", "year", 1)).toBe(0);
    expect(result.equivalence.map((run) => run.name)).toEqual(["main", "catch-up", "fast-forward"]);
    expect(new Set(result.equivalence.map((run) => run.hash)).size).toBe(1);
    expect(result.equivalence.every((run) => run.replay)).toBe(true);
    expect(result.dailyRoutineActivations).toHaveLength(365);
    expect(result.dailyRoutineActivations.every((count) => count > 0)).toBe(true);
    if (route === "off") expect(result.scriptedInputsUsed).toEqual([]);
    else expect(result.scriptedInputsUsed).toContain("scripted:dependent-learned-snack");
    for (const measure of SCENARIO_SOAK_MEASURES) {
      const samples = report.samples.filter((sample) => sample.measure === measure);
      const daily = samples.filter((sample) => sample.period.kind === "day");
      const monthly = samples.filter((sample) => sample.period.kind === "month");
      const yearly = samples.find((sample) => sample.period.kind === "year");
      expect(daily.map((sample) => sample.period.index)).toEqual(
        Array.from({ length: 365 }, (_, index) => index + 1),
      );
      expect(monthly.map((sample) => sample.period.index)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
      ]);
      const gauge = ["population", "foodAvailability", "unmetNeeds", "shelterUse"].includes(
        measure,
      );
      expect(yearly.value).toBe(
        gauge ? daily.at(-1).value : daily.reduce((sum, sample) => sum + sample.value, 0),
      );
      expect(monthly[0].value).toBe(
        gauge ? daily[29].value : daily.slice(0, 30).reduce((sum, sample) => sum + sample.value, 0),
      );
      expect(monthly[12].value).toBe(
        gauge ? daily[364].value : daily.slice(360).reduce((sum, sample) => sum + sample.value, 0),
      );
    }
  }
}, 1_800_000);
