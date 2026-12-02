import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSimulatorPackPorts } from "../../src/index.js";
import { invoke, REPO_ROOT, temporaryDirectory } from "../cli/helpers.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ports, runOk } from "./harness.js";

type Rec = Record<string, any>;

// Issue 525: pack rules fire and their commands run in the scenario engine. `rule-chain` (neutral
// fixture pack) sets rain 3000; `beacon.rain-rise` answers 4000 and `beacon.rain-fall` 3000 again,
// each on the other's `weather.changed`, until `maxDepth` 4 stops them.

let bundle: Rec;
let again: Rec;
let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;

beforeAll(async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
  const file = pack.scenarios.find((entry) => entry.name === "rule-chain");
  if (file === undefined) throw new Error("rule-chain is missing");
  const input = {
    artifact: built.value.artifact,
    source: pack.source,
    scenario: decodeResource(file.bytes, "rule-chain.json"),
  };
  bundle = (await runOk(input)).bundle as Rec;
  again = (await runOk(input)).bundle as Rec;
  scratch = await temporaryDirectory();
}, 120_000);

afterAll(() => scratch?.dispose());

const main = () => bundle.runs.find((run: Rec) => run.name === "main");

describe("rule firings in the scenario engine", () => {
  it("runs a fired intent as a command whose events carry the firing ID", () => {
    const run = main();
    const [rise] = run.rules.firings;
    const trigger = run.events.find(
      (event: Rec) => event.call === 0 && event.type === "weather.changed",
    );
    expect(rise).toEqual({
      call: 0,
      firingId: "rule-firing:7d59dc57a9ae8a99675fb0b24614157fff48f9097b3298fbc9f3db7f237597c7",
      ruleId: "beacon.rain-rise",
      ruleVersion: 1,
      depth: 1,
      trigger: { kind: "event", key: trigger.eventId, firedAt: 100000n },
      intent: {
        intentKey: "beacon.rain-rise@1/100000/0/0",
        commandType: "world.weather.set",
        commandVersion: 2,
        payload: { rainIntensity: 4000n },
      },
      commandId: "commandid_44e7c55bf4204dbf",
      disposition: "committed",
      calls: 1,
      events: 1,
    });
    const caused = run.events.filter((event: Rec) => event.ruleFiringId === rise.firingId);
    expect(
      caused.map((event: Rec) => [event.call, event.type, event.payload.rainIntensity]),
    ).toEqual([[1, "weather.changed", 4000]]);
  });

  it("derives each ID from its parts, and a re-run or a restart gives the same firings once", () => {
    const run = main();
    const { worldId, timelineId } = run.finalState;
    for (const firing of run.rules.firings) {
      const parts = [worldId, timelineId, firing.ruleId, firing.ruleVersion];
      const digest = sha256Hex(
        canonicalBytes([...parts, firing.trigger.key, firing.intent.intentKey]),
      );
      expect(firing.firingId).toBe(`rule-firing:${digest}`);
    }
    expect(canonicalBytes(again)).toEqual(canonicalBytes(bundle));
    const uninterrupted = bundle.runs.find((entry: Rec) => entry.name === "uninterrupted");
    expect(canonicalBytes(run.rules.firings)).toEqual(canonicalBytes(uninterrupted.rules.firings));
    const commands = run.rules.firings.flatMap((firing: Rec) => firing.commandId ?? []);
    expect(commands).toHaveLength(6);
    expect(new Set(commands).size).toBe(6);
    expect(new Set(run.rules.firings.map((firing: Rec) => firing.firingId)).size).toBe(9);
  });

  it("runs a chain at depth parent + 1 and suppresses it past maxDepth", () => {
    const chain = main().rules.firings.filter((firing: Rec) => firing.trigger.firedAt === 100000n);
    expect(
      chain.map((firing: Rec) => [firing.ruleId, firing.depth, firing.disposition, firing.reason]),
    ).toEqual([
      ["beacon.rain-rise", 1, "committed", undefined],
      ["beacon.rain-fall", 2, "committed", undefined],
      ["beacon.rain-rise", 3, "committed", undefined],
      ["beacon.rain-fall", 4, "committed", undefined],
      // The fourth command's `weather.changed` fires both rules past maxDepth: nothing is emitted.
      ["beacon.rain-fall", 5, "suppressed", "depth"],
      ["beacon.rain-rise", 5, "suppressed", "depth"],
      // The advance's zero-time part at 100000 runs the decision the fourth command re-dued, so
      // `beacon.on-choice` continues the chain at depth 5, past its maxDepth (the carried depth).
      ["beacon.on-choice", 5, "suppressed", "depth"],
    ]);
  });

  it("runs each firing at its own time, so live and fast-forward runs commit the same firings", async () => {
    // walk-out-of-den advances live in `main` and fast-forwards in `offline`; its reference rules fire
    // on routine choices, weather transitions and a daily schedule (worlds/fixture/reference).
    const reference = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
    const built = await buildWorldPack(reference.source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(`reference build failed: ${JSON.stringify(built.error)}`);
    const file = reference.scenarios.find((entry) => entry.name === "walk-out-of-den");
    if (file === undefined) throw new Error("walk-out-of-den is missing");
    const ran = (
      await runOk({
        artifact: built.value.artifact,
        source: reference.source,
        scenario: decodeResource(file.bytes, "walk-out-of-den.json"),
      })
    ).bundle as Rec;
    const runs = new Map(ran.runs.map((run: Rec) => [run.name, run]));
    const committed = (name: string) =>
      (runs.get(name) as Rec).rules.firings
        .filter((firing: Rec) => firing.disposition === "committed")
        .map((firing: Rec) => [firing.ruleId, firing.trigger.firedAt]);
    // Each committed firing's command ran at the time its rule fired.
    const ranAt = (name: string) =>
      (runs.get(name) as Rec).events
        .filter((event: Rec) => event.ruleFiringId !== undefined)
        .map((event: Rec) => event.simulationTime);
    expect(committed("main").length).toBeGreaterThan(0);
    expect(committed("offline")).toEqual(committed("main"));
    expect(ranAt("main")).toEqual(committed("main").map(([, at]: [string, bigint]) => at));
    expect(ranAt("offline")).toEqual(ranAt("main"));
    expect(ran.equivalences.map((entry: Rec) => [entry.id, entry.equivalent])).toEqual([
      ["live-vs-fast-forward", true],
    ]);
  }, 120_000);

  it("replays a journal recorded before rules ran with execution off, to its recorded hashes", async () => {
    const journal = join(scratch.path, "pre-rule-execution-state.json");
    await copyFile(
      join(REPO_ROOT, "packages/simulator/test/fixtures/pre-rule-execution-state.json"),
      journal,
    );
    const verified = await invoke(["simulate", "verify", "--bundle", journal]);
    expect(verified.run.exitCode).toBe(0);
    expect(verified.envelope.result).toEqual({
      bundleHash: "ed6f6e27d5ae479c2764831a810dcaf29f7b49843cb5eaae63642a85979fea4b",
      finalStateHash: "644a07de66e8ee1644d26862382950b05d145591cdd856be43391c52db066620",
      steps: 2,
    });
    const extended = await invoke(["simulate", "advance", "--state", journal, "--to", "400000"]);
    expect(extended.run.exitCode).toBe(0);
    expect(extended.envelope.result).toMatchObject({
      ruleDisposition: "recorded-not-executed",
      ruleFirings: [],
    });
  });
});

describe("a firing's depth across advance cuts", () => {
  it("is the same whether a live chunk ends at the firing's time or the advance fast-forwards", async () => {
    // neutral-conformance: `beacon.on-tide` fires at 120000 and its command re-dues the master's
    // decision there, so `beacon.on-choice` at 120000 runs at depth 2. With `stepMs` 20000 a live
    // chunk ends at 120000; the next chunk's zero-time part must continue that chain.
    const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
    const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
    const file = pack.scenarios.find((entry) => entry.name === "neutral-conformance");
    if (file === undefined) throw new Error("neutral-conformance is missing");
    const scenario = decodeResource(file.bytes, "neutral-conformance.json") as Rec;
    const firings = async (advance: (step: Rec) => Rec) => {
      const steps = scenario.steps.map((step: Rec) =>
        step.kind === "advance" ? advance(step) : step,
      );
      const result = await runOk({
        artifact: built.value.artifact,
        source: pack.source,
        scenario: { ...scenario, steps, assertions: [] },
      });
      const run = (result.bundle as Rec).runs.find((entry: Rec) => entry.name === "main");
      // The trigger event's ID (so the firing ID) names the chunk's command; the rest is the same.
      return run.rules.firings.map((firing: Rec) => [
        firing.ruleId,
        firing.trigger.firedAt,
        firing.depth,
        firing.disposition,
      ]);
    };
    const whole = await firings((step) => step);
    const cut = await firings((step) => ({ ...step, stepMs: 20_000n }));
    const fastForward = await firings(({ stepMs: _stepMs, ...step }) => ({
      ...step,
      mode: "fast-forward",
    }));
    const onChoice = whole.filter(
      (row: unknown[]) => row[0] === "beacon.on-choice" && row[1] === 120_000n,
    );
    expect(onChoice.map((row: unknown[]) => row[2])).toEqual([2]);
    expect(cut).toEqual(whole);
    expect(fastForward).toEqual(whole);
  }, 120_000);
});

describe("a rule whose intent the kernel refuses", () => {
  it("records the firing refused with its code and never retries it", async () => {
    const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
    const path = "rules/rain-rise.json";
    const original = pack.source.resources[path];
    if (original === undefined) throw new Error(`${path} is missing`);
    // The same rule, its intent's intensity past the kernel's range.
    const bytes = new TextEncoder().encode(
      new TextDecoder().decode(original).replace('{"$bigint":"4000"}', '{"$bigint":"-1"}'),
    );
    const manifest = structuredClone(pack.source.manifest);
    for (const entry of manifest.rules) if (entry.path === path) entry.sha256 = sha256Hex(bytes);
    const source = {
      ...pack.source,
      manifest,
      resources: { ...pack.source.resources, [path]: bytes },
    };
    const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
    const file = pack.scenarios.find((entry) => entry.name === "rule-chain");
    if (file === undefined) throw new Error("rule-chain is missing");
    const scenario = decodeResource(file.bytes, "rule-chain.json") as Rec;
    const result = await runOk({
      artifact: built.value.artifact,
      source,
      scenario: { ...scenario, assertions: [] },
    });
    const run = (result.bundle as Rec).runs.find((entry: Rec) => entry.name === "main");
    const rise = run.rules.firings.filter((firing: Rec) => firing.ruleId === "beacon.rain-rise");
    expect(rise.map((firing: Rec) => [firing.disposition, firing.code])).toEqual([
      ["refused", "precondition-failed"],
    ]);
    expect(run.events.filter((event: Rec) => event.ruleFiringId === rise[0].firingId)).toEqual([]);
  }, 120_000);
});
