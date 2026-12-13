import {
  buildWorldPack,
  canonicalBytes,
  createInMemoryWorldHost,
  createSimulatorPackPorts,
  decodeResource,
  loopbackTransport,
  SceneProjectionClient,
  seedGenesis,
  sha256Hex,
} from "/host.mjs";

// Issue 1013 budgets the warm frame-step median to one 60 Hz display frame.
export const TICK_FRAME_BUDGET_MS = 1000 / 60;
// Fastest expected game speed: one simulated minute per frame (operator, 2026-12-13).
export const FRAME_STEP_MS = 60_000n;
// Issue 1013 requires 20 warm live ticks for each step size.
const WARM_TICK_COUNT = 20;
// A fixed 30-day simulation month, independent of wall-clock calendar conventions.
export const SIMULATED_MONTH_MS = 30n * 24n * 60n * 60n * 1000n;
const ports = { sha256: async (bytes) => sha256Hex(bytes) };
const text = new TextEncoder();
const hashNode = (value) => sha256Hex(text.encode(JSON.stringify(value)));
function equal(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
}
async function inputOf(fixture) {
  const source = {
    manifest: decodeResource(Uint8Array.from(fixture.manifest), "manifest.json"),
    resources: Object.fromEntries(
      Object.entries(fixture.resources).map(([key, bytes]) => [key, Uint8Array.from(bytes)]),
    ),
    dependencyArtifacts: [],
  };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`build: ${JSON.stringify(built.error)}`);
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(`seed: ${JSON.stringify(seeded.error)}`);
  return { artifact: built.value.artifact, source, genesis: seeded.value.bundle };
}
export async function qualify(fixture, browser) {
  const input = await inputOf(fixture);
  const scenario = decodeResource(Uint8Array.from(fixture.scenario), fixture.id);
  const plans = [{ name: "main", steps: scenario.steps }, ...(scenario.variants ?? [])];
  equal(
    plans.map((plan) => plan.name),
    fixture.reference.runs.map((run) => run.name),
    `${browser}/${fixture.id}/runs`,
  );
  const records = [];
  for (const plan of plans) {
    let stepKey = "setup";
    let client;
    try {
      const expected = fixture.reference.runs.find((run) => run.name === plan.name);
      const host = await createInMemoryWorldHost({ ...input, scenario, run: plan.name }, ports);
      const initial = await host.snapshot();
      const scope = {
        tenantId: initial.state.tenantId,
        worldId: initial.state.worldId,
        timelineId: initial.state.timelineId,
        spaceId: initial.state.entities[0].spaceId,
      };
      let projection;
      let status;
      client = new SceneProjectionClient(
        scope,
        () => loopbackTransport(host, scope),
        (next, _scene, value) => {
          status = next;
          projection = value;
        },
      );
      await client.connect();
      await Promise.resolve();
      for (const step of plan.steps) {
        stepKey = step.key;
        await host.step(step);
        const snapshot = await host.snapshot();
        await Promise.resolve();
        equal(status, "ready", "loopback status");
        equal(String(projection?.revision), String(snapshot.state.revision), "loopback revision");
        equal(
          String(projection?.simulationTime),
          String(snapshot.state.simulationTime),
          "loopback time",
        );
      }
      const result = await host.finish();
      for (const [index, command] of result.commands.entries()) {
        stepKey = command.step;
        const expectedStep = expected.parity?.steps[index];
        if (expected.parity) {
          equal(
            sha256Hex(
              canonicalBytes({
                step: command.step,
                role: command.role,
                chunk: command.chunk,
                commandId: command.commandId,
              }),
            ),
            expectedStep?.identity,
            "command identity",
          );
          equal(
            sha256Hex(canonicalBytes(command.outcome)),
            expectedStep?.outcome,
            "command outcome",
          );
        }
      }
      if (expected.parity)
        equal(result.commands.length, expected.parity.steps.length, "command count");
      equal(result.finalStateHash, expected.finalStateHash, "finalStateHash");
      const node = JSON.parse(new TextDecoder().decode(canonicalBytes(result)))[1];
      const parts = Object.fromEntries(
        node[1].filter(([key]) => key !== "name").map(([key, value]) => [key, hashNode(value)]),
      );
      equal(Object.keys(parts).sort(), Object.keys(expected.parts).sort(), "golden part keys");
      for (const [key, value] of Object.entries(expected.parts))
        equal(parts[key], value, `golden part ${key}`);
      records.push({
        run: plan.name,
        finalStateHash: result.finalStateHash,
        parts,
        steps: plan.steps.map((step) => step.key),
      });
    } catch (error) {
      throw new Error(`${browser}/${fixture.id}/${plan.name}/step ${stepKey}: ${error.message}`);
    } finally {
      client?.disconnect();
    }
  }
  return records;
}
export async function timing(fixture, browser) {
  const input = await inputOf(fixture);
  const host = await createInMemoryWorldHost(input, ports);
  const initial = await host.snapshot();
  let simulationTime = initial.state.simulationTime;
  // Fixture reference live steps use six simulation hours (rain-shelter-comfort scenario).
  const sixHourStepMs = 21_600_000n;
  async function liveTick(stepMs, key) {
    simulationTime += stepMs;
    const start = performance.now();
    await host.step({ kind: "advance", key, mode: "live", stepMs, to: simulationTime });
    return performance.now() - start;
  }
  const coldFirstTickMs = await liveTick(sixHourStepMs, "timed-cold-tick");
  const warmFrameTickMs = [];
  const warmSixHourTickMs = [];
  for (let index = 0; index < WARM_TICK_COUNT; index++)
    warmFrameTickMs.push(await liveTick(FRAME_STEP_MS, `timed-frame-${index}`));
  for (let index = 0; index < WARM_TICK_COUNT; index++)
    warmSixHourTickMs.push(await liveTick(sixHourStepMs, `timed-six-hour-${index}`));
  function median(samples) {
    const sorted = [...samples].sort((left, right) => left - right);
    return (sorted[WARM_TICK_COUNT / 2 - 1] + sorted[WARM_TICK_COUNT / 2]) / 2;
  }
  const start = performance.now();
  await host.step({
    kind: "advance",
    key: "timed-month",
    mode: "fast-forward",
    to: simulationTime + SIMULATED_MONTH_MS,
  });
  const monthMs = performance.now() - start;
  await host.finish();
  return {
    browser,
    coldFirstTickMs,
    warmFrameTickMs,
    warmFrameTickMedianMs: median(warmFrameTickMs),
    warmFrameTickMaxMs: Math.max(...warmFrameTickMs),
    warmSixHourTickMs,
    warmSixHourTickMedianMs: median(warmSixHourTickMs),
    monthMs,
    frameStepMs: String(FRAME_STEP_MS),
    sixHourStepMs: String(sixHourStepMs),
    tickFrameBudgetMs: TICK_FRAME_BUDGET_MS,
    simulationMonthMs: String(SIMULATED_MONTH_MS),
  };
}
