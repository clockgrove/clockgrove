import { join } from "node:path";
import { canonicalBytes } from "@clockgrove/kernel";
import { buildWorldPack, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { behaviorPackOf, createSimulatorPackPorts, seedGenesis } from "../../src/genesis.js";
import { decodeScenario } from "../../src/scenario/document.js";
import { createPlanExecution } from "../../src/scenario/engine.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { advance, hall, ports, rain, runOk, SECTION_EPOCH, scenario } from "./harness.js";

it("retains incremental rule, retry and restart state with the pre-extraction canonical result", async () => {
  const { artifact, source } = await hall({ rules: true });
  const document = scenario({
    steps: [
      rain("rain", 3000),
      advance("first", SECTION_EPOCH + 120000n, "live", 60000n),
      { kind: "retry", key: "retry", of: "rain" },
      { kind: "restart", key: "restart" },
      advance("second", SECTION_EPOCH + 240000n, "fast-forward"),
    ],
  });
  // Captured from executePlan before the extraction, including the event stream and rule records.
  const digest = "801babba3d849a9b0727962618244c08b9eedc70f4f441be61a2392464aa123f";
  const stateHash = "ab5c0d9c78cac05577e136f235d710538f2b2bd85c181dd78f77c211f639de98";
  const { bundle } = await runOk({ artifact, source, scenario: document });
  expect(await ports.sha256(canonicalBytes(bundle.runs[0]))).toBe(digest);
  const seeded = await seedGenesis({ artifact, source }, ports);
  const validated = await validateWorldPack(source, createSimulatorPackPorts(ports));
  if (!seeded.ok || !validated.ok) throw new Error("fixture must seed and validate");
  const decoded = decodeScenario(document);
  const context = {
    scenario: decoded,
    pack: validated.value,
    seed: seeded.value.bundle,
    behaviorPack: behaviorPackOf(validated.value, seeded.value.bundle.artifact),
    sha256: ports.sha256,
  };
  const execution = createPlanExecution(context, "main", "scenario.steps", decoded.steps);
  const captured = createPlanExecution(context, "main", "scenario.steps", decoded.steps, {
    captureStepEvents: true,
  });
  await captured.step(decoded.steps[0]!);
  const batchEvents = bundle.runs[0]!.events;
  if (!Array.isArray(batchEvents)) throw new Error("full recording must contain event records");
  expect((await captured.snapshot()).events).toEqual(
    batchEvents.filter((event) => event.call === 0),
  );
  const streamed = createPlanExecution(
    { ...context, scenario: { ...decoded, recording: "summarised" } },
    "main",
    "scenario.steps",
    decoded.steps,
  );
  await streamed.step(decoded.steps[0]!);
  expect((await streamed.snapshot()).events).toEqual([]);
  const pending = execution.step(decoded.steps[0]!);
  const overlappingStep = expect(execution.step(decoded.steps[1]!)).rejects.toThrow("busy");
  const overlappingFinish = expect(execution.finish()).rejects.toThrow("busy");
  await Promise.all([overlappingStep, overlappingFinish]);
  await pending;
  expect((await execution.snapshot()).events).toEqual([]);
  for (const step of decoded.steps.slice(1)) {
    await Promise.resolve();
    await execution.step(step);
  }
  const result = await execution.finish();
  expect(await ports.sha256(canonicalBytes(result))).toBe(digest);
  expect(result.finalStateHash).toBe(stateHash);
  expect(result.replay.matches).toBe(true);
  await expect(execution.step(decoded.steps[0]!)).rejects.toThrow("terminal");
  await expect(execution.finish()).rejects.toThrow("terminal");
  const missingPolicy = createPlanExecution(
    { ...context, pack: { ...context.pack, behaviorPolicy: null } },
    "main",
    "scenario.steps",
  );
  await expect(missingPolicy.step(decoded.steps[0]!)).rejects.toMatchObject({
    code: "MISSING_BEHAVIOR_POLICY",
  });
  await expect(missingPolicy.finish()).rejects.toThrow("terminal");
  const failed = createPlanExecution(context, "main", "scenario.steps");
  await failed.step(decoded.steps[0]!);
  await expect(failed.step(decoded.steps[0]!)).rejects.toThrow("duplicate step key");
  await expect(failed.finish()).rejects.toThrow("terminal");
});

it("preserves later predicted rule boundaries across kernel input budgets", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error("fixture must build");
  const document = pack.scenarios.find(({ name }) => name === "neutral-conformance")!.document as {
    steps: unknown[];
  };
  const runs = [];
  for (const maxInputs of [1, 4]) {
    const scenario = {
      ...document,
      assertions: [],
      steps: [{ kind: "advance", key: "span", mode: "fast-forward", to: 355000n, maxInputs }],
    };
    runs.push(
      (await runOk({ artifact: built.value.artifact, source: pack.source, scenario })).bundle
        .runs[0]!,
    );
  }
  expect(runs.map(({ finalState }) => finalState.revision)).toEqual([57n, 57n]);
  expect(runs[0]!.finalStateHash).toBe(runs[1]!.finalStateHash);
  expect(runs[0]!.eventCounts).toEqual(runs[1]!.eventCounts);
});
