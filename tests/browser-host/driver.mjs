import {
  buildWorldPack,
  canonicalBytes,
  createInMemoryWorldHost,
  createSimulatorPackPorts,
  decodeResource,
  loopbackTransport,
  referencedBundle,
  runScenario,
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
const AFTER_LAST_STEP = "after the last step (finish)";
/** A failure that knows where it diverged: `step <key>`, `setup` or `AFTER_LAST_STEP`. */
class Mismatch extends Error {
  constructor(where, message) {
    super(message);
    this.where = where;
  }
}
function equal(actual, expected, label, where) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    const message = `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
    throw where === undefined ? new Error(message) : new Mismatch(where, message);
  }
}
/** The canonical node of a value: `[kind, payload]`, records as `["record", [[key, node], ...]]`. */
const nodeOf = (bytes) => JSON.parse(new TextDecoder().decode(bytes))[1];
const recordOf = (node) => new Map(node[1]);
/** The plain value of a canonical node of strings, nulls and records (copied reference values). */
const plainOf = (node) =>
  node[0] === "record"
    ? Object.fromEntries(
        node[1].map(([key, value]) => [key, plainOf(value)]).sort(([a], [b]) => (a < b ? -1 : 1)),
      )
    : node[0] === "null"
      ? null
      : node[1];
const sortedJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
/** Reference block hashes of canonical event nodes (packages/simulator/cli/reference.ts). */
function blockHashes(events, size) {
  const hashes = [];
  for (let start = 0; start < events.length; start += size) {
    const block = events
      .slice(start, start + size)
      .map((event) => {
        const json = JSON.stringify(event);
        return `${json.length}:${json}`;
      })
      .join("");
    hashes.push(sha256Hex(text.encode(block)).slice(0, 8));
  }
  return hashes;
}
/**
 * Where a run's differing golden parts first diverge: the step of the first event whose block hash
 * differs, else the ask steps whose answers the run recorded, else no step the reference can name.
 */
function divergence(differing, run, expected, ranges, answers) {
  const blocks = expected.eventBlocks;
  const events = run.get("events");
  if (differing.includes("events") && blocks && !blocks.summarised && events?.[0] === "array") {
    const actual = blockHashes(events[1], blocks.size);
    const wanted = blocks.hashes.match(/.{8}/gu) ?? [];
    let block = 0;
    while (block < Math.max(actual.length, wanted.length) && actual[block] === wanted[block])
      block += 1;
    const index = block * blocks.size;
    const range = ranges.find((entry) => index >= entry.from && index < entry.to);
    return {
      where: range ? `step ${range.key}` : AFTER_LAST_STEP,
      detail: `first differing event block starts at event #${index}`,
    };
  }
  if (differing.includes("answers") && answers.length) {
    const asks = [...new Set(answers.map((answer) => answer.step))];
    return asks.length === 1
      ? { where: `step ${asks[0]}`, detail: "its answer differs" }
      : {
          where: `one of ask steps ${asks.join(", ")}`,
          detail: "the reference hashes all answers together",
        };
  }
  return {
    where: AFTER_LAST_STEP,
    detail:
      "the reference holds only whole-run hashes for these parts, so no earlier step is named",
  };
}
// Top-level bundle fields that record the runs' results; the others are fixed at setup.
const RESULT_FIELDS = new Set(["assertions", "equivalences", "replayVerified"]);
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
  const hostRuns = new Map();
  for (const plan of plans) {
    let where = "setup";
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
      // Each step's recorded events, as index ranges of the run's event list.
      const ranges = [];
      for (const step of plan.steps) {
        where = `step ${step.key}`;
        await host.step(step);
        const snapshot = await host.snapshot();
        const from = ranges.at(-1)?.to ?? 0;
        ranges.push({ key: step.key, from, to: from + snapshot.events.length });
        await Promise.resolve();
        equal(status, "ready", "loopback status");
        equal(String(projection?.revision), String(snapshot.state.revision), "loopback revision");
        equal(
          String(projection?.simulationTime),
          String(snapshot.state.simulationTime),
          "loopback time",
        );
      }
      where = AFTER_LAST_STEP;
      const result = await host.finish();
      for (const [index, command] of result.commands.entries()) {
        const expectedStep = expected.parity?.steps[index];
        if (expected.parity) {
          where = `step ${command.step}`;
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
      where = AFTER_LAST_STEP;
      if (expected.parity)
        equal(result.commands.length, expected.parity.steps.length, "command count");
      const node = nodeOf(canonicalBytes(result));
      hostRuns.set(plan.name, JSON.stringify(node));
      const run = recordOf(node);
      const parts = Object.fromEntries(
        [...run].filter(([key]) => key !== "name").map(([key, value]) => [key, hashNode(value)]),
      );
      equal(Object.keys(parts).sort(), Object.keys(expected.parts).sort(), "golden part keys");
      const differing = Object.keys(expected.parts).filter(
        (key) => parts[key] !== expected.parts[key],
      );
      if (differing.length || result.finalStateHash !== expected.finalStateHash) {
        const found = divergence(differing, run, expected, ranges, result.answers ?? []);
        where = found.where;
        equal(result.finalStateHash, expected.finalStateHash, "finalStateHash");
        throw new Error(`golden parts ${differing.join(", ")} differ; ${found.detail}`);
      }
      records.push({
        run: plan.name,
        finalStateHash: result.finalStateHash,
        parts,
        steps: plan.steps.map((step) => step.key),
      });
    } catch (error) {
      throw new Error(
        `${browser}/${fixture.id}/${plan.name}/${error.where ?? where}: ${error.message}`,
      );
    } finally {
      client?.disconnect();
    }
  }
  // The golden is the reference of the bundle without the engine's list (packages/simulator/docs/conformance.md): the page
  // generates the complete bundle, whose runs must be the host's runs byte for byte.
  const label = `${browser}/${fixture.id}/bundle`;
  const ran = await runScenario(
    { artifact: input.artifact, source: input.source, scenario },
    ports,
  );
  if (!ran.ok) throw new Error(`${label}/setup: ${JSON.stringify(ran.error)}`);
  const reference = fixture.reference;
  const referenced = canonicalBytes(referencedBundle(ran.value.bundle));
  const top = recordOf(nodeOf(referenced));
  try {
    const { bundleHash, ...unhashed } = ran.value.bundle;
    equal(sha256Hex(canonicalBytes(unhashed)), bundleHash, "bundleHash", AFTER_LAST_STEP);
    const fields = Object.fromEntries(
      [...top].filter(([key]) => key !== "runs").map(([key, value]) => [key, hashNode(value)]),
    );
    equal(
      Object.keys(fields).sort(),
      Object.keys(reference.fields).sort(),
      "golden field keys",
      "setup",
    );
    for (const key of Object.keys(reference.fields).sort())
      equal(
        fields[key],
        reference.fields[key],
        `golden field ${key}`,
        RESULT_FIELDS.has(key) ? AFTER_LAST_STEP : "setup",
      );
    const bundleRuns = top.get("runs")[1];
    equal(bundleRuns.length, plans.length, "bundle run count", AFTER_LAST_STEP);
    for (const [index, plan] of plans.entries())
      if (JSON.stringify(bundleRuns[index]) !== hostRuns.get(plan.name))
        throw new Mismatch(AFTER_LAST_STEP, `bundle run ${plan.name} differs from the host's run`);
    for (const key of ["pack", "artifact"])
      equal(
        sortedJson(plainOf(top.get(key))),
        sortedJson(reference[key]),
        `golden ${key}`,
        "setup",
      );
    equal(referenced.length, reference.size, "output size", AFTER_LAST_STEP);
    const outputSha256 = sha256Hex(referenced);
    equal(outputSha256, reference.sha256, "output sha256", AFTER_LAST_STEP);
    for (const record of records) record.outputSha256 = outputSha256;
  } catch (error) {
    throw new Error(`${label}/${error.where ?? AFTER_LAST_STEP}: ${error.message}`);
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
