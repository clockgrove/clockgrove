import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalBytes, executeWorldKernel, type WorldKernelInput } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { committedEngineList, engineListChanges, engineListText } from "../../cli/engine-list.js";
import {
  compareWithReference,
  KernelEventStream,
  outputHash,
  parseReference,
  referenceBytes,
  referenceSteps,
  scenarioReference,
  valueHash,
} from "../../cli/reference.js";
import { runNamedScenario } from "../../cli/scenario.js";
import { createSimulatorPackPorts } from "../../src/genesis.js";
import { referencedBundle, runScenario } from "../../src/scenario/index.js";
import {
  FIXTURE_SCENARIO,
  type FixturePackOptions,
  fixtureScenario,
  writeFixturePack,
} from "../conformance/fixture-pack.js";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { advance, ports, SECTION_EPOCH } from "../scenario/harness.js";
import { invoke, temporaryDirectory } from "./helpers.js";

const WEATHER_JSON = '{"type":"world.weather.set","version":2,"payload":{"rainIntensity":0}}';

let scratch: Awaited<ReturnType<typeof temporaryDirectory>>;
let seeded: string;
let advanced: string;
beforeAll(async () => {
  scratch = await temporaryDirectory();
  seeded = join(scratch.path, "seeded.state");
  advanced = join(scratch.path, "advanced.state");
  expect(
    (await invoke(["simulate", "seed", "--pack", "worlds/fixture", "--out", seeded])).run.exitCode,
  ).toBe(0);
  await copyFile(seeded, advanced);
  expect(
    (await invoke(["simulate", "command", "--state", advanced, "--command", WEATHER_JSON])).run
      .exitCode,
  ).toBe(0);
});
afterAll(() => scratch.dispose());

describe("simulate diff", () => {
  it("exits 0 with an empty difference for byte-identical canonical files", async () => {
    const copy = join(scratch.path, "seeded-copy.state");
    await copyFile(seeded, copy);
    const { run, envelope } = await invoke(["simulate", "diff", seeded, copy]);
    expect(run.exitCode).toBe(0);
    expect(envelope).toMatchObject({
      status: "ok",
      refusal: null,
      result: { identical: true, fields: [], paths: [] },
    });
  });

  it("exits 1 with the sorted differing fields and the first paths of two state bundles", async () => {
    const { run, envelope } = await invoke(["simulate", "diff", seeded, advanced]);
    expect(run.exitCode).toBe(1);
    expect(envelope.status).toBe("failed");
    expect(envelope.refusal).toBeNull();
    expect(envelope.result).toEqual({
      identical: false,
      fields: ["bundleHash", "finalStateHash", "run", "steps"],
      paths: [
        "document.bundleHash",
        "document.finalStateHash",
        "document.run.commands.length (0 != 1)",
        "document.run.eventCounts.needs.changed",
        "document.run.eventCounts.weather.changed",
        "document.run.eventCounts.wellbeing.integrated",
        "document.run.events.length (0 != 3)",
        "document.run.finalState.entities[3].actor.integratedAt",
      ],
    });
  });

  it("exits 1 for two different scenario bundles", async () => {
    // Each bundle is a `simulate scenario` run's output, checked against its pack's reference.
    const bundleFile = async (
      pack: string,
      options: FixturePackOptions,
      scenario?: unknown,
    ): Promise<string> => {
      const root = join(scratch.path, `packs-${pack}`);
      const directory = await writeFixturePack(root, pack, options);
      if (scenario !== undefined)
        await writeFile(
          join(directory, "scenarios", `${FIXTURE_SCENARIO}.json`),
          encodeResource(scenario),
        );
      const outcome = await runNamedScenario({
        packRoot: root,
        name: FIXTURE_SCENARIO,
        runtime: "node",
      });
      const bytes = canonicalBytes((outcome.result as { bundle: unknown }).bundle);
      const reference = await readFile(join(directory, "goldens", `${FIXTURE_SCENARIO}.json`));
      expect(compareWithReference(new Uint8Array(reference), bytes)).toEqual({ match: true });
      const path = join(scratch.path, `${pack}.bundle`);
      await writeFile(path, bytes);
      return path;
    };
    const alpha = await bundleFile("alpha", { golden: "match" });
    const beta = await bundleFile(
      "beta",
      { golden: "mismatch" },
      {
        ...(fixtureScenario() as object),
        steps: [advance("span", SECTION_EPOCH + 120000n, "live", 60000n)],
      },
    );
    const { run, envelope } = await invoke(["simulate", "diff", alpha, beta]);
    expect(run.exitCode).toBe(1);
    expect(envelope.result).toEqual({
      identical: false,
      fields: ["assertions", "bundleHash", "runs", "scenario"],
      paths: [
        "document.assertions[0].observed",
        "document.bundleHash",
        "document.runs[0].commands.length (4 != 2)",
        "document.runs[0].decisions.length (20 != 12)",
        "document.runs[0].eventCounts.growth.integrated",
        "document.runs[0].eventCounts.location.changed",
        "document.runs[0].eventCounts.movement.completed",
        "document.runs[0].eventCounts.movement.region-exited",
      ],
    });
  });

  it("exits 3 naming the argument that is missing or not canonical bytes", async () => {
    const missing = await invoke(["simulate", "diff", join(scratch.path, "absent"), seeded]);
    expect(missing.run.exitCode).toBe(3);
    expect(missing.envelope.status).toBe("unreadable");
    expect(missing.envelope.refusal).toMatchObject({ code: "INPUT_UNREADABLE", path: "<a>" });

    const plain = join(scratch.path, "plain.json");
    await writeFile(plain, '{"a":1}\n');
    const notCanonical = await invoke(["simulate", "diff", seeded, plain]);
    expect(notCanonical.run.exitCode).toBe(3);
    expect(notCanonical.envelope.refusal).toMatchObject({
      code: "NOT_CANONICAL_BYTES",
      path: "<b>",
    });
  });
});

type Rec = Record<string, any>;

// The runtime's journal parity compares a Journal run with a committed reference's `parity` hashes and
// makes no kernel run of its own; its long runs hash a pure run's kernel outcomes the same way. Both must
// equal what the reference records from the bundle, or parity would fail (or pass) for the wrong reason.
it("records the parity hashes a pure run's kernel outcomes give", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
  // rule-chain records rule firings, whose events carry `ruleFiringId` in the bundle only.
  const file = pack.scenarios.find((entry) => entry.name === "rule-chain")!;
  const streams = new Map<string, KernelEventStream>();
  const ran = await runScenario(
    {
      artifact: built.value.artifact,
      source: pack.source,
      scenario: decodeResource(file.bytes, "rule-chain.json"),
    },
    {
      ...ports,
      driver: (run: string) => {
        const events = new KernelEventStream();
        streams.set(run, events);
        return {
          call: async (input: WorldKernelInput) => {
            const outcome = executeWorldKernel(input);
            if (outcome.ok) for (const event of outcome.result.events) events.add(event);
            return outcome;
          },
        };
      },
    },
  );
  if (!ran.ok) throw new Error(`scenario refused: ${JSON.stringify(ran.error)}`);
  const committed = parseReference(
    new Uint8Array(await readFile(join(WORLDS_ROOT, "fixture", "goldens", "rule-chain.json"))),
  );
  expect(committed).not.toBeNull();
  const bundle = ran.value.bundle as unknown as Rec;
  expect(committed!.runs.map((run) => run.name)).toEqual(bundle.runs.map((run: Rec) => run.name));
  for (const run of bundle.runs as Rec[]) {
    const parity = committed!.runs.find((entry) => entry.name === run.name)!.parity!;
    expect(parity.events).toBe(streams.get(run.name)!.digest());
    expect(parity.randomState).toBe(valueHash(run.randomState.after));
    expect(parity.schedules).toBe(valueHash(run.schedule.remaining));
    expect(parity.steps).toEqual(referenceSteps(run.commands));
  }

  // A different outcome of one step changes that step's hash, so the reference no longer matches.
  const edited = (edit: (copy: Rec) => void): Uint8Array => {
    const { bundleHash: _bundleHash, ...copy } = structuredClone(bundle);
    edit(copy);
    return canonicalBytes({ ...copy, bundleHash: valueHash(copy) });
  };
  const before = scenarioReference(canonicalBytes(bundle));
  const after = scenarioReference(
    edited((copy) => {
      copy.runs[0].commands[0].outcome = { ...copy.runs[0].commands[0].outcome, extra: 1 };
    }),
  );
  expect(after.runs[0]!.parity!.steps[0]!.outcome).not.toBe(
    before.runs[0]!.parity!.steps[0]!.outcome,
  );
  expect(after.runs[0]!.parity!.steps.slice(1)).toEqual(before.runs[0]!.parity!.steps.slice(1));

  // The engine's list is committed once and is the one a run records.
  const changes = engineListChanges(committedEngineList(), engineListText(bundle.kernel));
  expect(
    changes,
    `the engine's list differs from packages/simulator/engine-list:\n${changes.join("\n")}\nTo accept it, run \`pnpm run goldens:regenerate --engine-list\` and commit the files.`,
  ).toEqual([]);
  expect(
    engineListChanges(
      "command a.go 1\nevent a.went 1\nevent b.went 1\n",
      "command a.go 1\nevent a.went 2\nevent c.went 1\n",
    ),
  ).toEqual([
    "event a.went changed version from 1 to 2",
    "removed event b.went 1",
    "added event c.went 1",
  ]);

  // An output that differs only in that list has the same reference; a change to any other field,
  // or to anything in a run, gives another. The runtime hashes the same part of the bundle.
  expect(before.sha256).toBe(valueHash(referencedBundle(ran.value.bundle)));
  const listed = edited((copy) => copy.kernel.commands.push({ type: "unused.act", version: 1 }));
  expect(listed).not.toEqual(canonicalBytes(bundle));
  expect(scenarioReference(listed)).toEqual(before);
  expect(compareWithReference(referenceBytes(before), listed)).toEqual({ match: true });
  for (const field of Object.keys(bundle)) {
    if (field === "kernel" || field === "bundleHash") continue;
    const other = edited((copy) => {
      if (field === "runs") copy.runs[0].eventCounts.extra = 1;
      else copy[field] = [copy[field]];
    });
    expect(outputHash(other), field).not.toBe(before.sha256);
    if (field === "runs" || field === "artifact" || field === "pack") continue;
    expect(compareWithReference(referenceBytes(before), other)).toMatchObject({
      match: false,
      parts: [field],
    });
  }
  // A field no reference knows, and a bundleHash that is not the bundle's, do not pass either.
  expect(outputHash(edited((copy) => (copy.extra = 1)))).not.toBe(before.sha256);
  expect(() =>
    scenarioReference(canonicalBytes({ ...bundle, bundleHash: "0".repeat(64) })),
  ).toThrow("bundleHash is not the hash of its contents");

  // A reference whose parity hashes are malformed is not a reference file.
  const malformed = JSON.parse(new TextDecoder().decode(referenceBytes(before)));
  malformed.runs[0].parity.events = "not a digest";
  expect(parseReference(new TextEncoder().encode(JSON.stringify(malformed)))).toBeNull();
}, 120_000);
