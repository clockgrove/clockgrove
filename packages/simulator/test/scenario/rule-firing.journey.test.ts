import { join } from "node:path";
import {
  canonicalBytes,
  executeWorldKernel,
  RULE_MAX_FIRINGS,
  sha256Hex,
  type WorldKernelInput,
} from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { createSimulatorPackPorts, runScenario } from "../../src/index.js";
import { evaluateEquivalence } from "../../src/scenario/compare.js";
import { SCENARIO_RULE_TREE_BUDGET } from "../../src/scenario/engine.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { BELL_REASON, buildBellWorldSource } from "../fixtures/visitor-world.js";
import { ports, runOk } from "./harness.js";

type Rec = Record<string, any>;

// Issue 525: pack rules fire and their commands run in the scenario engine. `rule-chain` (neutral
// fixture pack) sets rain 3000; `beacon.rain-rise` answers 4000 and `beacon.rain-fall` 3000 again,
// each on the other's `weather.changed`, until `maxDepth` 4 stops them.

let bundle: Rec;
let again: Rec;
let input: { artifact: unknown; source: unknown; scenario: unknown };

beforeAll(async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
  const file = pack.scenarios.find((entry) => entry.name === "rule-chain");
  if (file === undefined) throw new Error("rule-chain is missing");
  input = {
    artifact: built.value.artifact,
    source: pack.source,
    scenario: decodeResource(file.bytes, "rule-chain.json"),
  };
  bundle = (await runOk(input)).bundle as Rec;
  again = (await runOk(input)).bundle as Rec;
}, 120_000);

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
      firingId: "rule-firing:52f2ed43bee478d07e63bc136d35f934b4ae3ea372cf65f410e3b011141c129c",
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
      commandId: "commandid_0e0b134a4939b229",
      disposition: "committed",
      calls: 1,
      events: 1,
    });
    const caused = run.events.filter((event: Rec) => event.ruleFiringId === rise.firingId);
    expect(
      caused.map((event: Rec) => [event.call, event.type, event.payload.rainIntensity]),
    ).toEqual([[1, "weather.changed", 4000]]);
  });

  it("hands a kernel driver each firing's ID with the calls of the firing's command", async () => {
    const seen: [string, string | null][] = [];
    const result = await runScenario(input, {
      ...ports,
      driver: (name: string) => ({
        call: async (call: WorldKernelInput, context?: { ruleFiringId?: string }) => {
          if (name === "main")
            seen.push([
              (call.input as unknown as { command: Rec }).command.commandId,
              context?.ruleFiringId ?? null,
            ]);
          return executeWorldKernel(call);
        },
      }),
    });
    if (!result.ok) throw new Error(`scenario refused: ${JSON.stringify(result.error)}`);
    expect(canonicalBytes(result.value.bundle)).toEqual(canonicalBytes(bundle));
    const ran = main().rules.firings.filter((firing: Rec) => firing.commandId !== null);
    const handed = seen.filter(([, firing]) => firing !== null);
    expect(new Map(handed)).toEqual(
      new Map(ran.map((firing: Rec) => [firing.commandId, firing.firingId])),
    );
    const commands = new Set(ran.map((firing: Rec) => firing.commandId));
    for (const [command, firing] of seen) expect(firing !== null).toBe(commands.has(command));
  });

  it("compares firings' dispositions in a rules equivalence", () => {
    const run = main();
    const changed = structuredClone(run);
    changed.rules.firings[0] = { ...changed.rules.firings[0], disposition: "refused" };
    const equivalence = {
      id: "firings",
      left: "main",
      right: "other",
      fields: ["rules"],
      eventTypes: [],
      ignoreEventTypes: [],
      ignoreStatePaths: [],
      expect: true,
    } as never;
    const same = evaluateEquivalence(
      equivalence,
      new Map([
        ["main", run],
        ["other", run],
      ]) as never,
    );
    const differs = evaluateEquivalence(
      equivalence,
      new Map([
        ["main", run],
        ["other", changed],
      ]) as never,
    );
    expect([same.equivalent, differs.equivalent]).toEqual([true, false]);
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

  it("keeps the chain's depth across a retry that commits nothing", async () => {
    // A retry resubmits `rise` unchanged; refused (revision-conflict), it is no new cause, so the
    // advance's zero-time part still runs `beacon.on-choice` at the carried depth 5.
    const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
    const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
    const file = pack.scenarios.find((entry) => entry.name === "rule-chain");
    if (file === undefined) throw new Error("rule-chain is missing");
    const scenario = decodeResource(file.bytes, "rule-chain.json") as Rec;
    const steps = scenario.steps.flatMap((step: Rec) =>
      step.kind === "restart" ? [{ key: "again", kind: "retry", of: "rise" }] : [step],
    );
    const result = await runOk({
      artifact: built.value.artifact,
      source: pack.source,
      scenario: { ...scenario, steps, variants: [], assertions: [] },
    });
    const run = (result.bundle as Rec).runs.find((entry: Rec) => entry.name === "main");
    const retry = run.commands.find((entry: Rec) => entry.step === "again");
    expect(retry.outcome).toMatchObject({ status: "refused", events: 0 });
    const onChoice = run.rules.firings.filter(
      (firing: Rec) => firing.ruleId === "beacon.on-choice" && firing.trigger.firedAt === 100000n,
    );
    expect(
      onChoice.map((firing: Rec) => [firing.depth, firing.disposition, firing.reason]),
    ).toEqual([[5, "suppressed", "depth"]]);
    expect(run.finalState.stateHash).toBe(main().finalState.stateHash);
  }, 120_000);

  it("runs each firing at its own time, so live and fast-forward runs commit the same firings", async () => {
    // walk-out-of-den advances live in `main` and fast-forwards in `offline`; its reference rules fire
    // on routine choices, weather transitions and a daily schedule (worlds/fixture/reference). Only
    // its first advance runs, the live one in two 12-hour chunks: rules fire at the day's start, in
    // the first chunk, and at its end, in the second, one on each side of the cut.
    const reference = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
    const built = await buildWorldPack(reference.source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(`reference build failed: ${JSON.stringify(built.error)}`);
    const file = reference.scenarios.find((entry) => entry.name === "walk-out-of-den");
    if (file === undefined) throw new Error("walk-out-of-den is missing");
    const scenario = decodeResource(file.bytes, "walk-out-of-den.json") as Rec;
    const first = (steps: Rec[]) => steps.filter((step: Rec) => step.key === "before-walk");
    const ran = (
      await runOk({
        artifact: built.value.artifact,
        source: reference.source,
        scenario: {
          ...scenario,
          steps: first(scenario.steps).map((step: Rec) => ({ ...step, stepMs: 43_200_000n })),
          variants: scenario.variants.map((variant: Rec) => ({
            ...variant,
            steps: first(variant.steps),
          })),
          assertions: [],
        },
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
    const times = new Set(committed("main").map(([, at]: [string, bigint]) => at));
    expect(times).toEqual(new Set([8_640_000_000n, 8_726_400_000n]));
    expect(committed("offline")).toEqual(committed("main"));
    expect(ranAt("main")).toEqual(committed("main").map(([, at]: [string, bigint]) => at));
    expect(ranAt("offline")).toEqual(ranAt("main"));
    expect(ran.equivalences.map((entry: Rec) => [entry.id, entry.equivalent])).toEqual([
      ["live-vs-fast-forward", true],
    ]);
  }, 120_000);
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

describe("a reaction tree past its budget of commands", () => {
  it("defaults the tree's budget to RULE_MAX_FIRINGS", () => {
    expect(SCENARIO_RULE_TREE_BUDGET).toBe(RULE_MAX_FIRINGS);
  });

  it("records the firings past the tree's budget suppressed: budget, emitting nothing", async () => {
    // In-process pack: rain-rise and rain-fall each emit 4 alternating intents (maxFanout 4,
    // maxDepth 2), so `rise` sets off 4 commands at depth 1 and 4 x 4 at depth 2. The test runs
    // at the bound with a tree budget of 6 (the engine's internal parameter, RULE_MAX_FIRINGS by
    // default) rather than running 4096 commands to reach it.
    const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
    const manifest = structuredClone(pack.source.manifest);
    const resources = { ...pack.source.resources };
    const level = (value: number) => ({
      op: "literal",
      type: "integer",
      value: { $bigint: String(value) },
    });
    for (const [name, on, first] of [
      ["rain-rise", 3000, 4000],
      ["rain-fall", 4000, 3000],
    ] as const) {
      const path = `rules/${name}.json`;
      const rule = JSON.parse(new TextDecoder().decode(resources[path])) as Rec;
      rule.budget = { ...rule.budget, maxDepth: 2, maxFanout: 4 };
      rule.condition.right = level(on);
      rule.intents = Array.from({ length: 4 }, (_, index) => ({
        ...rule.intents[0],
        payload: { rainIntensity: level(index % 2 === 0 ? first : 7000 - first) },
      }));
      const bytes = new TextEncoder().encode(JSON.stringify(rule));
      resources[path] = bytes;
      for (const entry of manifest.rules) if (entry.path === path) entry.sha256 = sha256Hex(bytes);
    }
    const source = { ...pack.source, manifest, resources };
    const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
    const file = pack.scenarios.find((entry) => entry.name === "rule-chain");
    if (file === undefined) throw new Error("rule-chain is missing");
    const scenario = decodeResource(file.bytes, "rule-chain.json") as Rec;
    const result = await runScenario(
      {
        artifact: built.value.artifact,
        source,
        scenario: {
          ...scenario,
          steps: scenario.steps.filter((step: Rec) => step.key === "rise"),
          variants: [],
          assertions: [],
        },
      },
      { ...ports, ruleTreeBudget: 6 },
    );
    if (!result.ok) throw new Error(`scenario refused: ${JSON.stringify(result.error)}`);
    const run = (result.value.bundle as Rec).runs.find((entry: Rec) => entry.name === "main");
    const ran = run.rules.firings.filter((firing: Rec) => firing.commandId !== null);
    const budget = run.rules.firings.filter((firing: Rec) => firing.reason === "budget");
    expect(ran).toHaveLength(6);
    expect(budget.length).toBeGreaterThan(0);
    expect(budget.every((firing: Rec) => firing.disposition === "suppressed")).toBe(true);
    const suppressed = new Set(budget.map((firing: Rec) => firing.firingId));
    expect(run.events.filter((event: Rec) => suppressed.has(event.ruleFiringId))).toEqual([]);
  }, 120_000);
});

// Issue 2178: the keeper shuts the gate on seeing the companion set out.
describe("a character's rule on what it perceives", () => {
  it("has the one who saw it act, names what it saw, and replays in every advance mode", async () => {
    const reference = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
    const manifest = structuredClone(reference.source.manifest) as Rec;
    const resources = { ...reference.source.resources };
    // The dependent sees the companion only dimly, so its rule on who set out never runs.
    for (const name of ["keeper", "dependent"]) {
      const id = `fixture.${name}-shuts-gate`;
      const path = `rules/${name}-shuts-gate.json`;
      const portalId = { op: "literal", type: "string", value: "fixture.fence-gate" };
      const bytes = encodeResource({
        schemaVersion: 1,
        id,
        version: 1,
        trigger: {
          kind: "perception",
          characterId: `fixture.${name}`,
          sense: "sight",
          eventType: "movement.started",
          aboutId: "fixture.companion",
        },
        bindings: [],
        condition: null,
        intents: [{ commandType: "portal.close", commandVersion: 1, payload: { portalId } }],
        budget: { maxDepth: 2, maxFanout: 1, cooldownMs: 0n },
      });
      resources[path] = bytes;
      manifest.rules.push({ id, version: 1, path, sha256: sha256Hex(bytes) });
    }
    const source = { ...reference.source, manifest, resources } as typeof reference.source;
    const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(`reference build failed: ${JSON.stringify(built.error)}`);
    const file = reference.scenarios.find((entry) => entry.name === "walk-out-of-den");
    if (file === undefined) throw new Error("walk-out-of-den is missing");
    const scenario = decodeResource(file.bytes, "walk-out-of-den.json") as Rec;
    const { bundle } = await runOk({
      artifact: built.value.artifact,
      source,
      scenario: { ...scenario, assertions: [] },
    });
    const shut = (bundle as Rec).runs.map((run: Rec) => {
      expect(run.replay.matches).toBe(true);
      const firings = run.rules.firings.filter(({ ruleId }: Rec) => /shuts-gate/.test(ruleId));
      const [first] = firings;
      const seen = run.events.find(
        ({ eventId }: Rec) => eventId === first.trigger.perceived.eventId,
      );
      expect(seen).toMatchObject({
        type: "movement.started",
        payload: { objectId: "fixture.companion" },
      });
      expect(first).toMatchObject({
        ruleId: "fixture.keeper-shuts-gate",
        trigger: { kind: "perception", perceived: { characterId: "fixture.keeper" } },
        disposition: "committed",
      });
      expect(
        run.events.find(({ ruleFiringId }: Rec) => ruleFiringId === first.firingId),
      ).toMatchObject({ type: "portal.closed", payload: { portalId: "fixture.fence-gate" } });
      return firings.map((entry: Rec) => [entry.ruleId, entry.trigger.firedAt, entry.disposition]);
    });
    expect(new Set(shut.flat().map(([ruleId]: [string]) => ruleId)).size).toBe(1);
    expect(shut[1]).toEqual(shut[0]);
  }, 120_000);

  it("sends a character only where the pack's visitor policy lets it leave, as the world does", async () => {
    // The pilot sees itself set out, and goes up to the tower: unless a binding keeps it in its room.
    const goes = async (kept: boolean) => {
      const source = await buildBellWorldSource();
      const { manifest, resources } = source;
      const put = (path: string, value: unknown) => {
        const bytes = encodeResource(value);
        resources[path] = bytes;
        return sha256Hex(bytes);
      };
      const id = "beacon.pilot-climbs";
      const text = (value: string) => ({ op: "literal", type: "string", value });
      const path = `rules/${id}.json`;
      const rule = {
        schemaVersion: 1,
        id,
        version: 1,
        trigger: {
          kind: "perception",
          characterId: "beacon.pilot",
          sense: "sight",
          eventType: "movement.started",
          aboutId: "beacon.pilot",
        },
        bindings: [],
        condition: null,
        intents: [
          {
            commandType: "character.go",
            commandVersion: 1,
            payload: { toSpaceId: text("beacon.tower"), reason: text(BELL_REASON) },
          },
        ],
        budget: { maxDepth: 2, maxFanout: 1, cooldownMs: 0n },
      };
      manifest.rules.push({ id, version: 1, path, sha256: put(path, rule) });
      const visitors = decodeResource(resources["policies/visitors.json"]!, "visitors") as Rec;
      if (kept)
        visitors.mobility.bindings.push({
          policyId: "stay",
          policyVersion: "1",
          scopeType: "object",
          scopeId: "beacon.pilot",
          rules: { crossSpace: "deny" },
        });
      const entry = manifest.policies.find((item: Rec) => item.path === "policies/visitors.json");
      entry.sha256 = put("policies/visitors.json", visitors);
      const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
      if (!built.ok) throw new Error(`bell build failed: ${JSON.stringify(built.error)}`);
      const pilot = decodeResource(resources["actors/pilot.json"]!, "pilot") as Rec;
      const { space } = pilot.placement;
      const room = manifest.spaces.find((item: Rec) => item.id === space.id);
      const { frame } = decodeResource(resources[room.path]!, room.path) as Rec;
      const pose = {
        frameId: frame.frameId,
        frameVersion: frame.version,
        coordinates: [500n, 500n],
      };
      const { bundle } = await runOk({
        artifact: built.value.artifact,
        source,
        scenario: {
          kind: "clockgrove.scenario",
          schemaVersion: 1,
          name: "pilot-climbs",
          pack: { id: manifest.id, version: manifest.version },
          steps: [
            {
              kind: "command",
              key: "sets-out",
              type: "movement.start",
              version: 1,
              payload: {
                objectId: "beacon.pilot",
                destination: { kind: "pose", pose },
                unitsPerSecond: 100n,
              },
            },
          ],
        },
      });
      const run = (bundle as Rec).runs[0];
      expect(run.replay.matches).toBe(true);
      const [firing] = run.rules.firings.filter(({ ruleId }: Rec) => ruleId === id);
      const left = run.events.some(({ type }: Rec) => type === "character.left");
      return [firing.disposition, firing.path, left];
    };
    expect(await goes(false)).toEqual(["committed", undefined, true]);
    expect(await goes(true)).toEqual(["refused", "payload.toSpaceId", false]);
  }, 120_000);
});
