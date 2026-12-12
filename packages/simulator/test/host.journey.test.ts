import { join } from "node:path";
import { canonicalBytes } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createInMemoryWorldHost, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { loadPack, WORLDS_ROOT } from "./conformance/pack-source.js";
import { advance, hall, ports, rain, runOk, SECTION_EPOCH, scenario } from "./scenario/harness.js";

it("runs each submitted command once with the simulator's events and pre-extraction hash", async () => {
  const { artifact, source } = await hall({ rules: true });
  const steps = [
    rain("rain", 3000),
    advance("first", SECTION_EPOCH + 120000n, "live", 60000n),
    { kind: "retry", key: "retry", of: "rain" },
    { kind: "restart", key: "restart" },
    advance("second", SECTION_EPOCH + 240000n, "fast-forward"),
  ];
  const document = scenario({ steps });
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const host = await createInMemoryWorldHost(
    { artifact, source, genesis: seeded.value.bundle, scenario: document },
    ports,
  );
  const initial = await host.snapshot();
  expect(initial.stateHash).toBe(seeded.value.bundle.finalStateHash);
  expect(initial.events).toEqual([]);
  (initial.state as { revision: bigint }).revision = -1n;
  expect((await host.snapshot()).state.revision).toBe(seeded.value.bundle.state.revision);
  const events: unknown[] = [];
  for (const [index, step] of steps.entries()) {
    await host.step(step);
    const snapshot = await host.snapshot();
    events.push(...snapshot.events);
    const expected = (
      await runOk({ artifact, source, scenario: scenario({ steps: steps.slice(0, index + 1) }) })
    ).bundle.runs[0]!;
    expect(snapshot.state).toEqual(expected.finalState);
    expect(snapshot.stateHash).toBe(expected.finalStateHash);
    expect(events).toEqual(expected.events);
  }
  const result = await host.finish();
  expect(result.finalStateHash).toBe(
    "399cf2741c1b340ee94c1cdcc02fcaa05aa902ba2dc3611fbdfa4ebac0e00e7c",
  );
  expect(await ports.sha256(canonicalBytes(result))).toBe(
    "055fed3feb6456d17b9657f6348da4d3829d7aa92bd9743ee6e0abb4c2da77db",
  );
  expect(result.replay.matches).toBe(true);
  await expect(host.step(rain("late", 0))).rejects.toThrow("terminal");
  await expect(host.snapshot()).rejects.toThrow("terminal");
  await expect(host.finish()).rejects.toThrow("terminal");
});

it("rejects forged genesis, malformed steps and overlap without executing rejected input", async () => {
  const { artifact, source } = await hall();
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const input = { artifact, source, genesis: seeded.value.bundle };
  await expect(
    createInMemoryWorldHost(
      { ...input, genesis: { ...input.genesis, finalStateHash: "forged" } },
      ports,
    ),
  ).rejects.toMatchObject({ code: "GENESIS_MISMATCH" });
  const host = await createInMemoryWorldHost(input, ports);
  await expect(host.step({ ...rain("rain", 3000), extra: true })).rejects.toMatchObject({
    code: "UNKNOWN_FIELD",
  });
  const pending = host.step(rain("rain", 3000));
  const rejectedStep = expect(host.step(rain("overlap", 1))).rejects.toThrow("busy");
  const rejectedRead = expect(host.snapshot()).rejects.toThrow("busy");
  await Promise.all([pending, rejectedStep, rejectedRead]);
  await expect(host.step(rain("rain", 1))).rejects.toMatchObject({ code: "INVALID_STEP" });
  await host.step(rain("next", 2000));
  const read = host.snapshot();
  const rejectedFinish = expect(host.finish()).rejects.toThrow("busy");
  await Promise.all([read, rejectedFinish]);
  const result = await host.finish();
  expect(result.commands.map((command) => command.step)).toEqual(["rain", "next"]);
});

it("retains learned cognition and prepared questions using the pack's scripted policies", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error("fixture must build");
  const file = pack.scenarios.find((entry) => entry.name === "learned-snack-dish")!;
  const document = decodeResource(file.bytes, file.name) as Record<string, unknown> & {
    steps: unknown[];
  };
  document.steps.push({
    kind: "ask",
    key: "memory",
    actor: "fixture.keeper",
    question: "Where did I eat?",
  });
  const artifact = built.value.artifact;
  const seeded = await seedGenesis({ artifact, source: pack.source }, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const expected = (await runOk({ artifact, source: pack.source, scenario: document })).bundle
    .runs[0]!;
  for (const recording of ["full", "summarised"]) {
    const host = await createInMemoryWorldHost(
      {
        artifact,
        source: pack.source,
        genesis: seeded.value.bundle,
        scenario: { ...document, recording },
      },
      ports,
    );
    const events: unknown[] = [];
    for (const step of document.steps) {
      if ((step as { kind: string }).kind === "ask") {
        await expect(host.step({ ...(step as object), key: "unprepared" })).rejects.toMatchObject({
          code: "INVALID_STEP",
          path: `scenario.steps[${document.steps.length - 1}].key`,
        });
        await expect(
          host.step({ ...(step as object), question: "A different question" }),
        ).rejects.toMatchObject({
          code: "INVALID_STEP",
          path: `scenario.steps[${document.steps.length - 1}].question`,
        });
      }
      await host.step(step);
      events.push(...(await host.snapshot()).events);
    }
    const result = await host.finish();
    expect(result.finalStateHash).toBe(expected.finalStateHash);
    expect(result.answers).toEqual(expected.answers);
    expect(events).toEqual(expected.events);
    if (recording === "full") {
      expect(result).toEqual(expected);
      expect(result.cognition!.beliefs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            beliefId: "belief:320174969a709cb78079e8f95309a4545ddc1225e98dc6c53fdc379f1f59a4e0",
            revision: 1,
            confidence: 7500,
            status: "active",
          }),
        ]),
      );
    }
  }
});
