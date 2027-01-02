import { join } from "node:path";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local qualification tooling has no declaration file.
import { checkLongRunBundle } from "../../../scripts/ci/qualify-wave1-long-run-checks.mjs";
import { createSimulatorPackPorts, previewSeedProjection, runScenario } from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";

it("reports a differentiated day and preserves model-free weekly long-run invariants", async () => {
  const pack = await loadPack(join(REPO_ROOT, "worlds/routine-household"));
  const ports = { sha256: async (bytes: Uint8Array) => sha256Hex(bytes) };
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
  const day = pack.scenarios.find((file) => file.name === "routine-day")!.document as Record<
    string,
    unknown
  >;
  const first = await execute(day);
  expect((await execute(day)).bytes).toEqual(first.bytes);
  const baseline = first.bundle.runs[0]!;
  expect(
    baseline.randomState.after
      .filter((stream) => stream.name.startsWith("routine-"))
      .map(({ name, draws }) => [name, draws]),
  ).toEqual([
    ["routine-choice", 43n],
    ["routine-time", 43n],
  ]);
  expect(baseline.schedule.remaining.map(({ dueAt }) => dueAt)).toEqual([86838336n, 90442960n]);
  for (const stream of ["routine-choice", "routine-time"]) {
    const source = {
      ...pack.source,
      manifest: {
        ...pack.source.manifest,
        expectedSeedProjectionHash: pack.source.manifest.expectedSeedProjectionHash,
        randomStreams: pack.source.manifest.randomStreams.map((entry: Record<string, unknown>) =>
          entry.name === stream ? { ...entry, state: [1, 2, 3, 4] } : entry,
        ),
      },
    };
    const preview = await previewSeedProjection(source, ports);
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    source.manifest.expectedSeedProjectionHash = preview.value.actual;
    const changed = await buildWorldPack(source, createSimulatorPackPorts(ports));
    if (!changed.ok) throw new Error(changed.error.code);
    const variant = await runScenario(
      { artifact: changed.value.artifact, source, scenario: { ...day, assertions: [] } },
      ports,
    );
    if (!variant.ok) throw new Error(JSON.stringify(variant.error));
    const report = variant.value.bundle.runs[0]!.routineDiversity!;
    expect(
      stream === "routine-choice"
        ? report.actors.map((actor) => actor.kinds)
        : report.actors.map((actor) => actor.lastDecisionAt),
    ).not.toEqual(
      stream === "routine-choice"
        ? baseline.routineDiversity!.actors.map((actor) => actor.kinds)
        : baseline.routineDiversity!.actors.map((actor) => actor.lastDecisionAt),
    );
  }
  for (const declaration of [
    { actorIds: ["sec.child", "sec.child"], from: 100000n, to: 86500000n },
    { actorIds: ["missing"], from: 100000n, to: 86500000n },
    { actorIds: ["sec.child"], from: 100000n, to: 100000n },
  ]) {
    const refused = await runScenario(
      {
        artifact: built.value.artifact,
        source: pack.source,
        scenario: { ...day, routineDiversity: declaration },
      },
      ports,
    );
    expect(refused).toMatchObject({ ok: false, error: { code: "MALFORMED_INPUT" } });
  }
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
