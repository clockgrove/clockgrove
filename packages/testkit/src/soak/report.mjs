import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import Ajv from "ajv";

const schema = JSON.parse(
  readFileSync(new URL("../../../../schemas/soak-report.schema.json", import.meta.url), "utf8"),
);
const validate = new Ajv({ allErrors: true }).compile(schema);

function evaluate(report) {
  if (!validate(report)) throw new Error(`Invalid soak report: ${JSON.stringify(validate.errors)}`);
  const seen = new Set();
  const breaches = [];
  for (const sample of report.samples) {
    const { measure, period, value, envelope, control } = sample;
    const key = `${period.kind}:${period.index}:${measure}`;
    if (seen.has(key)) throw new Error(`Duplicate soak observation: ${key}`);
    seen.add(key);
    if (period.kind === "day" && period.index > report.horizonDays)
      throw new Error(`Soak period exceeds horizon: ${key}`);
    if (envelope.minimum > envelope.maximum) throw new Error(`Inverted soak envelope: ${key}`);
    const bound =
      value < envelope.minimum ? "minimum" : value > envelope.maximum ? "maximum" : null;
    if (bound)
      breaches.push({
        measure,
        period: { ...period },
        value,
        limit: { bound, value: envelope[bound] },
        ...(control?.tripped ? { control: { ...control } } : {}),
      });
  }
  const status =
    breaches.length === 0
      ? "passed"
      : breaches.every((breach) => breach.control)
        ? "controlled"
        : "failed";
  return { breaches, status };
}

/** Evaluates supplied observations; the suite owns horizon and measure coverage. */
export function buildSoakReport(input) {
  const report = structuredClone({ ...input, breaches: [], status: "passed" });
  return { ...report, ...evaluate(report) };
}

/** Refuses schema-invalid reports and fabricated breach/control verdicts. */
export function validateSoakReport(report) {
  const expected = evaluate(report);
  if (report.status !== expected.status || !isDeepStrictEqual(report.breaches, expected.breaches))
    throw new Error("Soak verdict does not match observations and declared envelopes");
  return report;
}
