import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateNativeSoakHorizon } from "./native.mjs";
import { validateSoakReport } from "./report.mjs";

export async function qualifySoak(directory, { horizonDays = 365 } = {}) {
  validateNativeSoakHorizon(horizonDays);
  await mkdir(directory, { recursive: true });
  assert.equal((await readdir(directory)).length, 0, "Soak output must be empty");
  const manifest = {
    kind: "clockgrove.soak-qualification",
    horizonDays,
    status: "running",
    cells: [],
  };
  try {
    const { qualifyScenarioYear } = await import("./scenario-year.mjs");
    const { qualifyNativeYear } = await import("./native-year.mjs");
    const schema = JSON.parse(
      await readFile(
        new URL("../../../../schemas/soak-report.schema.json", import.meta.url),
        "utf8",
      ),
    );
    const measures = schema.$defs.sample.properties.measure.enum;
    for (const [engine, qualify] of [
      ["scenario", qualifyScenarioYear],
      ["native", qualifyNativeYear],
    ]) {
      const engineDirectory = resolve(directory, engine);
      const result = await qualify(engineDirectory, { horizonDays });
      assert.equal(result.status, "passed", engine);
      assert.deepEqual(
        result.routes.map(({ route }) => route),
        ["off", "scripted"],
      );
      for (const route of result.routes) {
        const artifact = JSON.parse(await readFile(resolve(engineDirectory, route.report), "utf8"));
        const report = validateSoakReport(artifact.report);
        assert.equal(report.engine, engine);
        assert.equal(report.route, route.route);
        assert.equal(report.horizonDays, horizonDays);
        assert.equal(report.status, "passed");
        for (const measure of measures) {
          for (const [kind, count] of [
            ["day", horizonDays],
            ["month", Math.ceil(horizonDays / 30)],
            ["year", 1],
          ]) {
            assert.deepEqual(
              report.samples
                .filter((sample) => sample.measure === measure && sample.period.kind === kind)
                .map((sample) => sample.period.index),
              Array.from({ length: count }, (_, index) => index + 1),
              `${engine}/${route.route}/${measure}/${kind}`,
            );
          }
        }
        manifest.cells.push({
          engine,
          route: route.route,
          report: `${engine}/${route.report}`,
          status: report.status,
        });
      }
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
  const [directory, horizon, ...extra] = process.argv.slice(2);
  if (directory === "--help" && horizon === undefined) {
    process.stdout.write(
      "Usage: pnpm test:soak [empty-output-directory] [horizon-days:1..365]\nNightly: scenario/native × off/scripted; default horizon 365 days.\n",
    );
  } else {
    if (extra.length || process.argv.slice(2).some((value) => value.startsWith("--")))
      throw new Error("Usage: pnpm test:soak [empty-output-directory] [horizon-days:1..365]");
    await qualifySoak(resolve(directory ?? ".qualification/soak"), {
      horizonDays: horizon === undefined ? 365 : Number(horizon),
    });
  }
}
