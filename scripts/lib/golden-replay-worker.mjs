// One replay worker of `pnpm run goldens:regenerate` (scripts/regenerate-goldens.mjs), forked with an IPC
// channel. It replays one unit per message, as the simulator's tests replay it, and answers
// `{ ok: true, reference?, intents?, ruleIds? }` or `{ ok: false, fatal, messages }`: `fatal` is a
// failure that is no conformance check (a refused or failing long run, a crash). A scenario answers the
// ids of the rules that emitted an intent in it and a pack's checks the ids of its rules, so the command
// checks each pack's rule-intent coverage over all its scenarios. Every simulation the command runs, runs
// here; scripts/lib/golden-proofs.mjs digests the code this module loads.
import "../../packages/simulator/cli/typescript-hooks.mjs";

const { loadPack } = await import("../../packages/simulator/test/conformance/pack-source.ts");
const { checkScenarios } = await import("../../packages/simulator/test/conformance/scenarios.ts");
const { ResourceLedger } = await import("../../packages/simulator/test/conformance/runtime.ts");
const checks = await import("../../packages/simulator/test/conformance/checks.ts");
const { failedLongRunChecks } = await import("../ci/qualify-wave1-long-runs.mjs");
const { referenceBytes, scenarioReference } = await import(
  "../../packages/simulator/cli/reference.ts"
);
const { readPackDirectory } = await import("../../packages/simulator/cli/pack-source.ts");
const { runInNode } = await import("../../packages/simulator/cli/runtime.ts");
const { fromBase64, toWireRequest } = await import("../../packages/simulator/cli/wire.ts");
const { readFile } = await import("node:fs/promises");

class LongRunFailure extends Error {}

/**
 * A scenario of a pack: Node, and workerd parity when `workers`. The pack-wide rule-intent check needs
 * every scenario, so the command makes it from the rule ids each scenario's runs emitted an intent for.
 */
async function replayScenario(unit) {
  const pack = await loadPack(unit.directory);
  const scenarios = pack.scenarios.filter((scenario) => scenario.name === unit.scenario);
  const { evidence } = await checkScenarios({ ...pack, scenarios }, new ResourceLedger(), {
    workers: unit.workers,
    ruleIntents: false,
  });
  // A summarised run keeps its intents as a `StreamSummary` (a count and a digest), which names no rule.
  const intents = new Set();
  for (const item of evidence)
    for (const run of item.bundle.runs ?? []) {
      const list = run.rules?.intents;
      if (Array.isArray(list)) for (const intent of list) intents.add(String(intent.ruleId));
    }
  return { intents: [...intents].sort() };
}

/** The pack-level checks of conformance.test.ts, each run even when another failed. */
async function packChecks(unit) {
  const messages = [];
  const attempt = async (check) => {
    try {
      return await check();
    } catch (error) {
      if (error?.name !== "ConformanceFailure") throw error;
      messages.push(error.message);
      return undefined;
    }
  };
  const pack = await attempt(() => loadPack(unit.directory));
  if (pack !== undefined) {
    const build = await attempt(() => checks.checkValidateAndBuild(pack));
    await attempt(() => checks.checkReproducibleBuild(pack));
    await attempt(() => checks.checkArtifactImmutability(pack));
    if (build !== undefined) await attempt(() => checks.checkSeedGenesis(pack, build));
    await attempt(() => checks.checkContractCoverage(pack));
    await attempt(async () => checks.checkScenarioGoldenLayout(pack));
  }
  if (messages.length > 0) {
    const error = new Error(messages.join("\n"));
    error.name = "ConformanceFailure";
    throw error;
  }
  return { ruleIds: [...new Set(await checks.packRuleIds(pack))].sort() };
}

/** A Wave 1 long run in Node: its reference bytes, or a LongRunFailure. */
async function longRun(unit) {
  const files = await readPackDirectory(unit.packDirectory);
  const { response } = await runInNode(
    await toWireRequest({
      manifestBytes: files.manifest,
      resourceBytes: files.resources,
      media: files.media,
      scenarioBytes: new Uint8Array(await readFile(unit.scenarioFile)),
    }),
  );
  if (!response.ok)
    throw new LongRunFailure(
      `long run ${unit.label} was refused: ${JSON.stringify({
        stage: response.stage,
        code: response.code,
        path: response.path,
        message: response.message,
      })}`,
    );
  const bytes = fromBase64(response.bundle);
  // The run records failed assertions and invariants in its bundle; such a bundle is no reference.
  const failed = await failedLongRunChecks(unit.packDirectory, bytes);
  if (failed.length > 0)
    throw new LongRunFailure(
      `long run ${unit.label} failed its long-run checks: ${failed.join(", ")}`,
    );
  return { reference: Buffer.from(referenceBytes(scenarioReference(bytes))).toString("base64") };
}

const replays = { scenario: replayScenario, "pack-checks": packChecks, "long-run": longRun };

process.on("message", async (unit) => {
  try {
    process.send({ ok: true, ...(await replays[unit.kind](unit)) });
  } catch (error) {
    const conformance = error?.name === "ConformanceFailure";
    process.send({
      ok: false,
      fatal: !conformance,
      messages: [
        conformance || error instanceof LongRunFailure
          ? error.message
          : String(error?.stack ?? error),
      ],
    });
  }
});
process.send({ ready: true });
