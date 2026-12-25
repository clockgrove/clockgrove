import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalBytes } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createInMemoryWorldHost, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { REPO_ROOT, readEnvelope, runExecutable, temporaryDirectory } from "./cli/helpers.js";
import { loadPack, WORLDS_ROOT } from "./conformance/pack-source.js";
import { advance, hall, rain, runOk, SECTION_EPOCH, scenario } from "./scenario/harness.js";

const ports = {
  sha256: async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
};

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
    "ab5c0d9c78cac05577e136f235d710538f2b2bd85c181dd78f77c211f639de98",
  );
  expect(await ports.sha256(canonicalBytes(result))).toBe(
    "801babba3d849a9b0727962618244c08b9eedc70f4f441be61a2392464aa123f",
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
        await expect(
          host.step({
            kind: "sequence",
            key: "nested-question",
            steps: [{ ...(step as object), key: "unprepared" }],
          }),
        ).rejects.toMatchObject({
          code: "INVALID_STEP",
          path: `scenario.steps[${document.steps.length - 1}].steps[0].key`,
        });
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
      await host.step(
        recording === "summarised" && (step as { kind: string }).kind === "ask"
          ? { kind: "sequence", key: "prepared-question", steps: [step] }
          : step,
      );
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
            beliefId: "belief:f32d811cf7a262e5279473ca7222307faa900e5b2ee3419115f7d79066195bfa",
            revision: 1,
            confidence: 7500,
            status: "active",
          }),
        ]),
      );
    }
  }
});

it("owns the construction source and resource bytes across asynchronous seeding", async () => {
  const original = await hall();
  const replacement = await hall({ rules: true });
  const seeded = await seedGenesis(original, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const step = advance("span", SECTION_EPOCH + 240000n, "fast-forward");
  const document = scenario({ steps: [step] });
  const expected = (await runOk({ ...original, scenario: document })).bundle.runs[0];
  for (const mutation of ["replace", "bytes", "shared"]) {
    const input = {
      ...original,
      source: structuredClone(original.source),
      genesis: seeded.value.bundle,
      scenario: document,
    };
    if (mutation === "shared") {
      const path = Object.keys(input.source.resources)[0]!;
      const bytes = input.source.resources[path]!;
      const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
      shared.set(bytes);
      input.source.resources[path] = shared;
    }
    const pending = createInMemoryWorldHost(input, ports);
    if (mutation === "replace") input.source = replacement.source;
    else Object.values(input.source.resources)[0]!.fill(0);
    const host = await pending;
    await host.step(step);
    expect(await host.finish()).toEqual(expected);
  }
});

it("records variant refusal paths identically to the simulator", async () => {
  const pack = await hall();
  const seeded = await seedGenesis(pack, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const step = { ...rain("denied", 3000), via: { actor: "sec.parent", capability: "missing@1" } };
  const document = scenario({ steps: [], variants: [{ name: "variant", steps: [step] }] });
  const expected = (await runOk({ ...pack, scenario: document })).bundle.runs[1]!;
  const host = await createInMemoryWorldHost(
    { ...pack, genesis: seeded.value.bundle, scenario: document, run: "variant" },
    ports,
  );
  for (const [raw, code, field] of [
    [{ ...step, extra: true }, "UNKNOWN_FIELD", "extra"],
    [{ kind: "retry", key: "retry", of: "missing" }, "INVALID_STEP", "of"],
  ] as const)
    await expect(host.step(raw)).rejects.toMatchObject({
      code,
      path: `scenario.variants[0].steps[0].${field}`,
    });
  await host.step(step);
  const result = await host.finish();
  expect(result.commands[0]!.outcome).toMatchObject({
    code: "CAPABILITY_NOT_HELD",
    path: "scenario.variants[0].steps[0].via.capability",
  });
  expect(result).toEqual(expected);
});

it("allows correction of advances before the settled world time", async () => {
  const pack = await hall();
  const seeded = await seedGenesis(pack, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const host = await createInMemoryWorldHost({ ...pack, genesis: seeded.value.bundle }, ports);
  await expect(host.step(advance("span", 1n, "fast-forward"))).rejects.toMatchObject({
    code: "INVALID_STEP",
    path: "scenario.steps[0].to",
  });
  await host.step(advance("span", SECTION_EPOCH + 60000n, "fast-forward"));
  expect((await host.snapshot()).state.simulationTime).toBe(SECTION_EPOCH + 60000n);
  await expect(
    host.step(advance("live", SECTION_EPOCH + 64097n, "live", 1n)),
  ).rejects.toMatchObject({
    code: "SCENARIO_BOUND_EXCEEDED",
    path: "scenario.steps[1].stepMs",
  });
  const corrected = advance("live", SECTION_EPOCH + 60002n, "live", 1n);
  await host.step(corrected);
  const expected = (
    await runOk({
      ...pack,
      scenario: {
        ...scenario({
          steps: [advance("span", SECTION_EPOCH + 60000n, "fast-forward"), corrected],
        }),
        name: "in-page",
      },
    })
  ).bundle.runs[0]!;
  expect(await host.finish()).toEqual(expected);
});

it("refuses cyclic and deeply nested data before copying steps or scenario metadata", async () => {
  const pack = await hall();
  const seeded = await seedGenesis(pack, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const input = { ...pack, genesis: seeded.value.bundle };
  const host = await createInMemoryWorldHost(input, ports);
  const cyclic: Record<string, unknown> = {};
  cyclic.loop = cyclic;
  let deep: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) deep = { loop: deep };
  for (const payload of [cyclic, deep]) {
    const step = { ...rain("rain", 1), payload };
    const refusal = {
      code: "MALFORMED_INPUT",
      path: `scenario.steps[0].payload${".loop".repeat(33)}`,
    };
    await expect(host.step(step)).rejects.toMatchObject(refusal);
    await expect(
      createInMemoryWorldHost({ ...input, scenario: scenario({ steps: [step] }) }, ports),
    ).rejects.toMatchObject(refusal);
  }
  await host.step(rain("rain", 3000));
  expect((await host.finish()).commands).toHaveLength(1);
});

it("preserves hashing port receivers through snapshots and completion", async () => {
  const pack = await hall();
  class HashingPorts {
    hash = ports.sha256;
    sha256(bytes: Uint8Array) {
      return this.hash(bytes);
    }
  }
  const receiverPorts = new HashingPorts();
  const seeded = await seedGenesis(pack, receiverPorts);
  if (!seeded.ok) throw new Error("fixture must seed");
  const host = await createInMemoryWorldHost(
    { ...pack, genesis: seeded.value.bundle },
    receiverPorts,
  );
  expect((await host.snapshot()).stateHash).toBe(seeded.value.bundle.finalStateHash);
  expect((await host.finish()).finalStateHash).toBe(seeded.value.bundle.finalStateHash);
});

it("rejects overlapping operations as busy while completion is pending", async () => {
  const pack = await hall();
  const seeded = await seedGenesis(pack, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const host = await createInMemoryWorldHost({ ...pack, genesis: seeded.value.bundle }, ports);
  const pending = host.finish();
  // Completion awaits no port since the state hash is the kernel's fingerprint, so each overlapping
  // call is made before it can settle.
  const overlapping = [host.snapshot(), host.step(rain("overlap", 1)), host.finish()];
  for (const call of overlapping) await expect(call).rejects.toThrow("busy");
  await pending;
  await expect(host.snapshot()).rejects.toThrow("terminal");
});

it("refuses noncanonical retained payloads without poisoning later submissions", async () => {
  const pack = await hall();
  const seeded = await seedGenesis(pack, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  for (const payload of [
    { rainIntensity: Array(1) },
    JSON.parse('{"rainIntensity":3000,"__proto__":{"polluted":true}}') as unknown,
  ]) {
    const host = await createInMemoryWorldHost({ ...pack, genesis: seeded.value.bundle }, ports);
    await expect(host.step({ ...rain("rain", 3000), payload })).rejects.toMatchObject({
      code: "MALFORMED_INPUT",
      path: "scenario.steps[0]",
    });
    await host.step(rain("rain", 3000));
    const result = await host.finish();
    expect(result.commands).toHaveLength(1);
    expect(() => canonicalBytes(result)).not.toThrow();
  }
});

it("completes a generated brief quest through the host without a cognition policy", async () => {
  const scratch = await temporaryDirectory();
  try {
    const output = join(scratch.path, "pack");
    const generated = await runExecutable([
      "pack",
      "from-brief",
      "--brief",
      join(REPO_ROOT, "worlds/fixture/world-brief.yaml"),
      "--out",
      output,
    ]);
    expect(readEnvelope(generated.stdout).refusal).toBeNull();
    expect(generated.exitCode).toBe(0);
    const pack = await loadPack(output);
    const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error(built.error.message);
    const artifact = built.value.artifact;
    const seeded = await seedGenesis({ artifact, source: pack.source }, ports);
    if (!seeded.ok) throw new Error(seeded.error.message);
    const document = pack.scenarios.find((entry) => entry.name === "quest")!.document as {
      steps: unknown[];
    };
    const host = await createInMemoryWorldHost(
      { artifact, source: pack.source, genesis: seeded.value.bundle, scenario: document },
      ports,
    );
    const scripted = (claim: string) => [
      {
        claim,
        words: "The one who wrote my part told me",
        how: { way: "told", tellerId: "pack-author" },
        record: { kind: "script", id: "brief.actor-1", revision: 0 },
      },
    ];
    const before = await host.snapshot();
    expect(
      before.state.entities.find(({ objectId }) => objectId === "brief.actor-1"),
    ).toMatchObject({
      personality: { communicationStyle: "Attentive and practical." },
    });
    for (const [text, answer] of [
      [
        "The keeper needs food, water or shelter from rain.",
        "The keeper needs food, water or shelter from rain.",
      ],
      ["What do you remember?", "A mobile keeper who eats, drinks and remembers the cistern."],
    ])
      expect(await host.talk({ actorId: "brief.actor-1", text: text! })).toEqual({
        text: answer,
        sources: scripted(answer!),
      });
    // Its author's line is said again with whose words it is.
    expect(await host.talk({ actorId: "brief.actor-1", text: "How do you know?" })).toEqual({
      text: "A mobile keeper who eats, drinks and remembers the cistern: The one who wrote my part told me.",
      sources: scripted("A mobile keeper who eats, drinks and remembers the cistern."),
    });
    expect(await host.snapshot()).toEqual(before);
    for (const step of document.steps) await host.step(step);
    const result = await host.finish();
    expect(result.answers).toEqual([
      {
        step: "quest-1-wake-1",
        actor: "brief.actor-1",
        question: "The keeper needs food, water or shelter from rain.",
        mode: "cognitive",
        answer: "The keeper needs food, water or shelter from rain.",
        cited: [],
        withheld: [],
        sources: scripted("The keeper needs food, water or shelter from rain."),
      },
    ]);
    expect(result.replay.matches).toBe(true);
  } finally {
    await scratch.dispose();
  }
});

it("matches runtime first-turn scripted Talk for pack-authored Personality without retaining a session", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error("fixture must build");
  const artifact = built.value.artifact;
  const seeded = await seedGenesis({ artifact, source: pack.source }, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const host = await createInMemoryWorldHost(
    { artifact, source: pack.source, genesis: seeded.value.bundle },
    ports,
  );
  const before = await host.snapshot();
  for (const [actorId, style] of [
    ["fixture.keeper", "warm"],
    ["fixture.companion", "terse"],
  ]) {
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(await host.talk({ actorId: actorId!, text: "Hello" })).toEqual({
        text: `[${style}] Scripted fixture reply: you have said 1 thing to me in this conversation.`,
      });
    }
  }
  const secondTurn = { actorId: "fixture.keeper", text: "Hello again", messageCount: 2 };
  expect(await host.talk(secondTurn)).toEqual({
    text: "[warm] Scripted fixture reply: you have said 2 things to me in this conversation.",
  });
  for (const messageCount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const input = { actorId: "fixture.keeper", text: "Hello", messageCount };
    await expect(host.talk(input)).rejects.toMatchObject({
      code: "MALFORMED_INPUT",
      path: "talk.messageCount",
    });
  }
  await expect(host.talk({ actorId: "fixture.cedar", text: "Hello" })).rejects.toMatchObject({
    code: "INVALID_STEP",
    path: "talk.actorId",
  });
  await expect(host.talk({ actorId: "fixture.keeper", text: "" })).rejects.toMatchObject({
    code: "MALFORMED_INPUT",
    path: "talk.text",
  });
  expect(await host.snapshot()).toEqual(before);
  await host.finish();
  await expect(host.talk({ actorId: "fixture.keeper", text: "Hello" })).rejects.toThrow("terminal");
});

async function talkPack(path: string) {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", path));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error("fixture must build");
  const input = { artifact: built.value.artifact, source: pack.source };
  const seeded = await seedGenesis(input, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  return {
    pack,
    host: await createInMemoryWorldHost({ ...input, genesis: seeded.value.bundle }, ports),
  };
}

it("allows scripted Talk for a cognitive pack actor without a perception policy", async () => {
  const { host } = await talkPack("");
  expect(await host.talk({ actorId: "beacon.master", text: "Hello" })).toEqual({
    text: "[measured] Scripted fixture reply: you have said 1 thing to me in this conversation.",
  });
});

it("refuses scripted Talk after the addressed actor dies", async () => {
  const { pack, host } = await talkPack("reference");
  const file = pack.scenarios.find((entry) => entry.name === "death-and-successor")!;
  const document = decodeResource(file.bytes, file.name) as { steps: unknown[] };
  for (const step of document.steps) await host.step(step);
  const before = await host.snapshot();
  expect(
    before.state.entities.find((entity) => entity.objectId === "fixture.keeper")?.lifecycle?.status,
  ).toBe("dead");
  await expect(host.talk({ actorId: "fixture.keeper", text: "Hello" })).rejects.toMatchObject({
    code: "INVALID_STEP",
    path: "talk.actorId",
  });
  expect(await host.snapshot()).toEqual(before);
});

it("answers scripted disclosure questions from the addressed actor's admitted memories", async () => {
  const { pack, host } = await talkPack("reference");
  const question = { actorId: "fixture.companion", text: "Is the snack dish still full?" };
  expect(await host.talk(question)).toEqual({ text: "I don't know." });
  const file = pack.scenarios.find((entry) => entry.name === "memory-answers")!;
  const document = decodeResource(file.bytes, file.name) as { steps: unknown[] };
  for (const step of document.steps.slice(0, 2)) await host.step(step);
  const before = await host.snapshot();
  expect(await host.talk(question)).toEqual({ text: "I don't know." });
  expect(await host.talk({ ...question, actorId: "fixture.keeper" })).toMatchObject({
    text: "I remember: episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood (I saw it). I am withholding something I remember.",
  });
  expect(await host.talk({ actorId: "fixture.keeper", text: "Snacks?" })).toMatchObject({
    text: "I remember: episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood (I saw it). I am withholding something I remember.",
  });
  expect(await host.talk({ actorId: "fixture.keeper", text: "fixture:snack?" })).toEqual({
    text: "[warm] Scripted fixture reply: you have said 1 thing to me in this conversation.",
  });
  expect(await host.snapshot()).toEqual(before);
});

it("answers scripted Talk from direct memories when Personality actor learning is off", async () => {
  const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error("fixture must build");
  const seeded = await seedGenesis({ artifact: built.value.artifact, source: pack.source }, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const file = pack.scenarios.find((entry) => entry.name === "memory-answers")!;
  const document = decodeResource(file.bytes, file.name) as { steps: unknown[] };
  const host = await createInMemoryWorldHost(
    {
      artifact: built.value.artifact,
      source: pack.source,
      genesis: seeded.value.bundle,
      scenario: { ...document, learning: "off", recording: "summarised" },
    },
    ports,
  );
  for (const step of document.steps.slice(0, 2)) await host.step(step);
  await host.step({ kind: "restart", key: "disclosure-restart" });
  const before = await host.snapshot();
  expect(await host.talk({ actorId: "fixture.keeper", text: "Snacks?" })).toMatchObject({
    text: "I remember: episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood (I saw it).",
  });
  expect(await host.snapshot()).toEqual(before);
});

it("excludes episodes and beliefs from Talk when actor retrieval is disabled", async () => {
  for (const learning of ["on", "off"]) {
    const pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
    const path = "policies/disclosure.json";
    const policy = decodeResource(pack.source.resources[path]!, path) as {
      actors: { actorId: string; withhold: unknown[]; retrievalScopes?: string[] }[];
    };
    const keeper = policy.actors.find(({ actorId }) => actorId === "fixture.keeper")!;
    keeper.retrievalScopes = learning === "on" ? [] : ["world"];
    keeper.withhold = [];
    pack.source.resources[path] = encodeResource(policy);
    pack.source.manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
      await ports.sha256(pack.source.resources[path]);
    const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
    if (!built.ok) throw new Error("fixture must build");
    const seeded = await seedGenesis(
      { artifact: built.value.artifact, source: pack.source },
      ports,
    );
    if (!seeded.ok) throw new Error("fixture must seed");
    const document = pack.scenarios.find(({ name }) => name === "memory-answers")!.document as {
      steps: unknown[];
    };
    const host = await createInMemoryWorldHost(
      {
        artifact: built.value.artifact,
        source: pack.source,
        genesis: seeded.value.bundle,
        scenario: { ...document, ...(learning === "off" ? { learning } : {}) },
      },
      ports,
    );
    for (const step of document.steps.slice(0, 2)) await host.step(step);
    expect(await host.talk({ actorId: "fixture.keeper", text: "Snacks?" })).toMatchObject({
      text: "I don't know.",
    });
  }
});
