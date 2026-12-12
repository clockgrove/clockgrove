import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import declaration from "../../tests/ci/scenario-matrix.json" with { type: "json" };
import { ownedSubprocess, withSubprocessDeadline } from "../lib/subprocess.mjs";
import { evaluateScenarioMatrix } from "./scenario-matrix.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const proofs = declaration.scenarios.flatMap(({ obligations }) =>
  Object.values(obligations).flat(),
);
// Upper bound from Qualification's qualification-commands job.
const timeoutMs = 120 * 60_000;

async function run(directory, name, cwd, config, files) {
  const titles = new Set(
    proofs.filter((proof) => files.includes(proof.file) && !proof.launcher).map(({ name }) => name),
  );
  // Vitest's filter separates ancestors with " > ", its JSON reporter with a space.
  // Selection can include a wider set. Only exact JSON identities qualify below.
  const pattern = [...titles]
    .map((title) => title.split(" ").map(RegExp.escape).join(" (?:> )?"))
    .join("|");
  const file = `${name}.json`;
  const env = { ...process.env, CLOCKGROVE_SCENARIO_RESULTS: directory };
  delete env.CLOCKGROVE_CONFORMANCE_WORLDS;
  // The complete Wave 2 journal is owned by its distributed lane, never this subset.
  delete env.CLOCKGROVE_WAVE2_EVIDENCE;
  const result = await ownedSubprocess(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "--config",
      config,
      ...files.map((file) => path.relative(cwd, path.join(root, file))),
      "-t",
      `^(?:${pattern})$`,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${path.join(directory, file)}`,
    ],
    { cwd, env, inherit: true, timeoutMs },
  );
  // Vitest also writes usable assertion results when a test fails.
  if (result.error || result.status !== 0) {
    console.error(`${name} failed`, result.error ?? result.signal ?? result.status);
    process.exitCode = 1;
  }
  return file;
}

async function evaluate(directory, parents) {
  const reports = [];
  const children = (await readdir(directory)).filter((file) => file.endsWith(".results.json"));
  for (const file of [...parents, ...children]) {
    try {
      const report = JSON.parse(await readFile(path.join(directory, file), "utf8"));
      if (parents.includes(file)) {
        reports.push({ file, report });
        continue;
      }
      const launcher = await readFile(path.join(directory, `${file}.launcher`), "utf8");
      for (const suite of report.testResults) {
        reports.push({
          file,
          report: {
            launcher: launcher.replaceAll(" > ", " "),
            file: suite.name,
            cases: suite.assertionResults,
          },
        });
      }
    } catch (error) {
      console.error(`Cannot read scenario report ${file}`, error);
      process.exitCode = 1;
    }
  }
  const result = evaluateScenarioMatrix(declaration, reports);
  for (const { id, obligations } of result.scenarios) {
    console.log(id, obligations.map((cell) => `${cell.obligation}=${cell.status}`).join(" "));
    for (const cell of obligations)
      if (cell.status !== "passed") console.error(JSON.stringify(cell));
  }
  for (const error of result.errors) console.error(error);
  if (result.status !== "passed") process.exitCode = 1;
}

await withSubprocessDeadline(async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "clockgrove-scenarios-"));
  try {
    const simulator = path.join(root, "packages/simulator");
    await evaluate(directory, [
      await run(directory, "conformance", simulator, "vitest.config.ts", [
        "packages/simulator/test/conformance/conformance.test.ts",
      ]),
      await run(directory, "replay", simulator, "vitest.long-run.config.ts", [
        "packages/simulator/test/conformance/conformance.long-run.test.ts",
      ]),
      await run(directory, "runtime", root, "apps/runtime/vitest.long-run.config.ts", [
        "apps/runtime/test/journal-parity.long-run.test.ts",
        "apps/runtime/test/native-parity.long-run.test.ts",
        "apps/runtime/test/scenario-client-branch.long-run.test.ts",
      ]),
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, timeoutMs);
