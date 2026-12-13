import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readPackDirectory, sdkSource } from "../../packages/simulator/cli/pack-source.ts";
import {
  createSimulatorPackPorts,
  runScenario,
  seedGenesis,
} from "../../packages/simulator/src/index.ts";
import { referenceStateInvariant } from "../../packages/testkit/src/soak/native.mjs";
import { validateSoakReport } from "../../packages/testkit/src/soak/report.mjs";
import {
  runScenarioSoak,
  SCENARIO_SOAK_MEASURES,
} from "../../packages/testkit/src/soak/scenario.mjs";
import { qualifyScenarioYear } from "../../packages/testkit/src/soak/scenario-year.mjs";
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

// A three-day real-engine journey proves the collector; full-year continuity remains separate.
test("fixture scenario matches audited daily counters, growth and ecology on both routes with distinct catch-up boundaries", async () => {
  const directory = new URL("../../worlds/fixture/reference/", import.meta.url).pathname;
  const source = sdkSource(await readPackDirectory(directory));
  const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
  const built = await buildWorldPack(source, createSimulatorPackPorts({ sha256 }));
  expect(built.ok).toBe(true);
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, { sha256 });
  expect(seeded.ok).toBe(true);
  const state = seeded.value.bundle.state;
  const invariant = (value) => referenceStateInvariant(value, {}, {});
  for (const mutate of [
    (copy) => {
      copy.entities.find((entity) => entity.objectId === "fixture.den").pose.coordinates[0] += 1n;
    },
    (copy) => {
      copy.ecology.plants.find((plant) => plant.objectId === "fixture.cedar").stage += 1;
    },
    (copy) => {
      copy.processes[0].nextAt += 1n;
    },
  ]) {
    const copy = structuredClone(state);
    mutate(copy);
    expect(invariant(copy)).not.toEqual(invariant(state));
  }
  const schema = JSON.parse(
    await readFile(new URL("../../schemas/soak-report.schema.json", import.meta.url), "utf8"),
  );
  expect(SCENARIO_SOAK_MEASURES).toEqual(schema.$defs.sample.properties.measure.enum);
  for (const route of ["off", "scripted"]) {
    const result = await runScenarioSoak({
      artifact: built.value.artifact,
      source,
      route,
      horizonDays: 3,
      envelopes,
    });
    const report = validateSoakReport(JSON.parse(JSON.stringify(result.report)));
    expect(report.status).toBe("passed");
    expect(report.breaches).toEqual([]);
    expect(report.samples).toHaveLength(5 * 18);
    const sample = (measure, kind, index) =>
      report.samples.find(
        (entry) =>
          entry.measure === measure && entry.period.kind === kind && entry.period.index === index,
      ).value;
    // Audited independently from a full-recording scenario: raw event/mutation/decision arrays,
    // canonical cognitive records (8 off / 6 scripted relationships), state/queue sizes and actors.
    // Fixture v1.8 adds personality feature bytes to decision candidates (5360, 2640, 2640/day).
    // Column order below excludes only host-clock durations; no expected value comes from this report.
    const measures = SCENARIO_SOAK_MEASURES.filter((measure) => !measure.endsWith("Duration"));
    const expected =
      route === "off"
        ? [
            [1, 34, 6, 6, 0, 0, 0, 1, 35438, 0, 52596, 89302, 3, 4095, 1211, 3333],
            [1, 82, 4, 3, 0, 0, 0, 3, 83348, 0, 38533, 122410, 3, 4080, 1597, 6666],
            [1, 40, 3, 3, 0, 0, 0, 3, 40875, 0, 32561, 73427, 3, 4071, 1277, 6666],
          ]
        : [
            [1, 34, 6, 6, 0, 0, 0, 1, 35438, 0, 52596, 89302, 3, 4095, 1211, 3333],
            [1, 99, 4, 3, 0, 0, 0, 3, 102457, 0, 38631, 143936, 3, 4080, 1597, 6666],
            [1, 40, 3, 3, 0, 0, 0, 3, 41837, 0, 28328, 69990, 3, 4072, 1366, 6666],
          ];
    expect([1, 2, 3].map((day) => measures.map((measure) => sample(measure, "day", day)))).toEqual(
      expected,
    );
    expect(result.variantBoundaries).toEqual({ "catch-up": [1, 3], "fast-forward": [3] });
    expect(sample("catchUpDuration", "day", 1)).toBeGreaterThan(0);
    expect(sample("fastForwardDuration", "day", 1)).toBe(0);
    expect(sample("catchUpDuration", "year", 1)).toBeGreaterThan(0);
    expect(sample("fastForwardDuration", "year", 1)).toBeGreaterThan(0);
    expect(sample("modelCalls", "year", 1)).toBe(0);
    expect(sample("toolCalls", "year", 1)).toBe(0);
    expect(result.equivalence.map((run) => run.name)).toEqual(["main", "catch-up", "fast-forward"]);
    expect(new Set(result.equivalence.map((run) => run.hash)).size).toBe(1);
    expect(result.equivalence.every((run) => run.replay)).toBe(true);
    expect(result.dailyRoutineActivations).toHaveLength(3);
    expect(result.dailyRoutineActivations.every((count) => count > 0)).toBe(true);
    if (route === "off") expect(result.scriptedInputsUsed).toEqual([]);
    else expect(result.scriptedInputsUsed).toContain("scripted:dependent-learned-snack");
    for (const measure of SCENARIO_SOAK_MEASURES) {
      const samples = report.samples.filter((sample) => sample.measure === measure);
      const daily = samples.filter((sample) => sample.period.kind === "day");
      const monthly = samples.filter((sample) => sample.period.kind === "month");
      const yearly = samples.find((sample) => sample.period.kind === "year");
      expect(daily.map((sample) => sample.period.index)).toEqual([1, 2, 3]);
      expect(monthly.map((sample) => sample.period.index)).toEqual([1]);
      const gauge = ["population", "foodAvailability", "unmetNeeds", "shelterUse"].includes(
        measure,
      );
      expect(yearly.value).toBe(
        gauge ? daily.at(-1).value : daily.reduce((sum, sample) => sum + sample.value, 0),
      );
      expect(monthly[0].value).toBe(
        gauge ? daily[2].value : daily.reduce((sum, sample) => sum + sample.value, 0),
      );
    }
  }
});

test("trusted fixture arrivals enter routines while unauthorised authoring refuses", async () => {
  const source = sdkSource(
    await readPackDirectory(new URL("../../worlds/fixture/reference/", import.meta.url).pathname),
  );
  const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
  const built = await buildWorldPack(source, createSimulatorPackPorts({ sha256 }));
  expect(built.ok).toBe(true);
  const artifact = built.value.artifact;
  const scenario = {
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "author-refusal",
    pack: { id: artifact.packId, version: artifact.version },
    learning: "off",
    rules: "off",
    steps: [
      {
        kind: "command",
        key: "resident",
        type: "world.entity.create",
        version: 1,
        payload: {
          schemaVersion: 1,
          opId: "resident",
          action: "create",
          target: "entity",
          id: "soak.resident-1",
          symbol: null,
          archetypeId: "fixture.resident-kind@1",
          spaceId: { id: "fixture.neighborhood" },
          locationId: { id: "fixture.den" },
        },
      },
    ],
  };
  const refused = await runScenario({ artifact, source, scenario }, { sha256 });
  expect(refused.ok).toBe(true);
  expect(refused.value.bundle.runs[0].commands[0].outcome).toMatchObject({
    status: "refused",
    code: "invalid-input",
    path: "input.branchAuthoringAuthorized",
  });
  const malformed = await runScenario(
    { artifact, source, scenario },
    {
      sha256,
      authoredBranch: { principalId: "soak-author", worldMembershipId: "" },
    },
  );
  expect(malformed).toMatchObject({
    ok: false,
    error: { code: "MALFORMED_INPUT", path: "ports.authoredBranch" },
  });
  const result = await runScenarioSoak({
    artifact,
    source,
    route: "off",
    horizonDays: 3,
    envelopes,
    residentArrivalDays: [1],
  });
  expect(validateSoakReport(result.report).status).toBe("passed");
  expect(result.dailyRoutineActivations).toEqual([7, 4, 4]);
  // A day1 arrival gets its immediate decision plus the day2/day3 daily decisions.
  expect(result.workload.arrivals).toEqual([
    {
      id: "soak.resident-1",
      at: "8726400000",
      principalId: "soak-author",
      worldMembershipId: "soak-author-membership",
      routineDueAt: "8726400000",
      routineDecisions: 3,
    },
  ]);
  expect(result.dailyRoutineActivations.every((count) => count > 0)).toBe(true);
  expect(
    result.equivalence.every((run) => run.replay && run.hash === result.equivalence[0].hash),
  ).toBe(true);
  await expect(
    runScenarioSoak({
      artifact,
      source,
      route: "off",
      horizonDays: 3,
      envelopes,
      residentArrivalDays: [1, 1],
    }),
  ).rejects.toThrow("strictly increasing");
});

test("two-day qualification proves the earlier scripted memory before dependent learning becomes effective", async () => {
  const directory = await mkdtemp(join(tmpdir(), "soak-two-days-"));
  try {
    const result = await qualifyScenarioYear(directory, { horizonDays: 2 });
    expect(result.status).toBe("passed");
    const scripted = JSON.parse(await readFile(join(directory, "scripted.json"), "utf8"));
    expect(scripted.scriptedInputsUsed).toContain("scripted:keeper-snack-memory-1");
    expect(scripted.scriptedInputsUsed).not.toContain("scripted:dependent-learned-snack");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
