import { join } from "node:path";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { checkLongRunBundle } from "../../../scripts/ci/qualify-wave1-long-run-checks.mjs";
import { createSimulatorPackPorts, runScenario } from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";

it("reports a differentiated day and preserves model-free weekly long-run invariants", async () => {
  const pack = await loadPack(join(REPO_ROOT, "worlds/routine-household"));
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(built.error.code);
  const execute = async (scenario: unknown) => {
    const result = await runScenario(
      { artifact: built.value.artifact, source: pack.source, scenario },
      ports,
    );
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.bundle.assertions.every((entry) => entry.passed)).toBe(true);
    return result.value;
  };
  const day = pack.scenarios.find((file) => file.name === "routine-day")!.document;
  const first = await execute(day);
  expect((await execute(day)).bytes).toEqual(first.bytes);
  const week = pack.scenarios.find((file) => file.name === "routine-week")!.document as Record<
    string,
    unknown
  >;
  const advance = (week.steps as Record<string, unknown>[]).at(-1)!;
  const compared = {
    ...week,
    steps: [
      ...(week.steps as unknown[]).slice(0, -1),
      { ...advance, mode: "live", stepMs: 86400000n },
    ],
    variants: [{ name: "aggregate", steps: week.steps }],
    equivalences: [
      {
        id: "small-step-vs-aggregate",
        left: "main",
        right: "aggregate",
        fields: ["events", "finalState"],
        eventTypes: [
          "environment.phase-changed",
          "weather.transitioned",
          "growth.stage-changed",
          "lifecycle.stage-changed",
          "lifecycle.born",
          "lifecycle.died",
        ],
        ignoreStatePaths: [["revision"]],
      },
    ],
  };
  const full = await execute(compared);
  const summary = await execute({ ...compared, recording: "summarised" });
  expect(canonicalBytes(summary.bundle.runs.map((run) => run.routineDiversity))).toEqual(
    canonicalBytes(full.bundle.runs.map((run) => run.routineDiversity)),
  );
  const checks = checkLongRunBundle(summary.bundle, { maxPopulation: 8 });
  expect(checks.filter((check: { status: string }) => check.status === "failed")).toEqual([]);
  expect(checks.filter((check: { status: string }) => check.status === "passed")).toHaveLength(10);
  for (const run of full.bundle.runs) {
    expect(run.routineDiversity!.total).toBeGreaterThan(100);
    const decisions = run.decisions as readonly { decision: { simulationTime: bigint } }[];
    expect(decisions.at(-1)!.decision.simulationTime).toBeGreaterThan(100000n + 6n * 86400000n);
  }
});
