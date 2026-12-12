import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import { expect, test } from "vitest";
import { buildSoakReport, validateSoakReport } from "../../packages/testkit/src/soak/report.mjs";

test("serialized soak reports validate and identify each uncontrolled or controlled envelope breach", async () => {
  const directory = await mkdtemp(join(tmpdir(), "soak-report-"));
  try {
    const input = {
      engine: "scenario",
      route: "off",
      seed: "fixture-reference",
      horizonDays: 365,
      samples: [
        {
          measure: "events",
          unit: "count",
          period: { kind: "day", index: 1 },
          value: 12,
          envelope: { minimum: 0, maximum: 10 },
        },
        {
          measure: "foodAvailability",
          unit: "quantity",
          period: { kind: "month", index: 1 },
          value: 2,
          envelope: { minimum: 3, maximum: 20 },
          control: { name: "food-intervention", tripped: true },
        },
        {
          measure: "population",
          unit: "actors",
          period: { kind: "year", index: 1 },
          value: 5,
          envelope: { minimum: 5, maximum: 8 },
        },
      ],
    };
    const file = join(directory, "report.json");
    await writeFile(file, JSON.stringify(buildSoakReport(input)));
    const report = JSON.parse(await readFile(file, "utf8"));
    const schema = JSON.parse(
      await readFile(new URL("../../schemas/soak-report.schema.json", import.meta.url), "utf8"),
    );
    const validate = new Ajv().compile(schema);
    expect(validate(report)).toBe(true);
    expect(validateSoakReport(report)).toEqual({
      ...input,
      status: "failed",
      breaches: [
        {
          measure: "events",
          period: { kind: "day", index: 1 },
          value: 12,
          limit: { bound: "maximum", value: 10 },
        },
        {
          measure: "foodAvailability",
          period: { kind: "month", index: 1 },
          value: 2,
          limit: { bound: "minimum", value: 3 },
          control: { name: "food-intervention", tripped: true },
        },
      ],
    });
    const controlled = structuredClone(input);
    controlled.samples[0].control = { name: "event-budget", tripped: true };
    const controlledReport = buildSoakReport(controlled);
    expect(validateSoakReport(controlledReport).status).toBe("controlled");
    for (const name of [" ", "\t\r\n"]) {
      for (const location of ["samples", "breaches"]) {
        const malformed = structuredClone(controlledReport);
        malformed[location][0].control.name = name;
        await writeFile(file, JSON.stringify(malformed));
        const serialized = JSON.parse(await readFile(file, "utf8"));
        expect(validate(serialized)).toBe(false);
        expect(() => validateSoakReport(serialized)).toThrow(/Invalid soak report/);
      }
      expect(() =>
        buildSoakReport({
          ...controlled,
          samples: [{ ...controlled.samples[0], control: { name, tripped: true } }],
        }),
      ).toThrow(/Invalid soak report/);
    }
    controlled.samples[0].control.tripped = false;
    expect(buildSoakReport(controlled).status).toBe("failed");
    expect(
      validateSoakReport(buildSoakReport({ ...input, samples: [input.samples[2]] })).status,
    ).toBe("passed");
    for (const samples of [
      [],
      [{ ...input.samples[0], value: Number.NaN }],
      [{ ...input.samples[0], value: Infinity }],
      [{ ...input.samples[0], value: -1 }],
      [{ ...input.samples[0], envelope: { minimum: 3, maximum: 2 } }],
      [input.samples[0], input.samples[0]],
      [{ ...input.samples[0], period: { kind: "day", index: 366 } }],
      [{ ...input.samples[0], measure: "typo" }],
      [{ ...input.samples[0], envelope: {} }],
    ])
      expect(() => buildSoakReport({ ...input, samples })).toThrow();
    expect(() => validateSoakReport({ ...report, status: "passed" })).toThrow(/verdict/);
    expect(() => validateSoakReport({ ...report, breaches: [] })).toThrow(/verdict/);
    const unnamed = structuredClone(report);
    delete unnamed.breaches[0].limit;
    expect(validate(unnamed)).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
