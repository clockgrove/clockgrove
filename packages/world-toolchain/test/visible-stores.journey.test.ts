// test-tier: 1
// test-seconds: 3
// test-claim: Looks and pack visible agree on soil, harvest and store levels across ship, tavern and farm.
// test-reason: Reads seeded packs through the author CLI and compares newcomer pictures.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { buildView, decodeAnswer } from "../../client/src/picture-view.js";
import { decodeOpaqueId } from "../../contracts/src/index.js";
import type { WorldState } from "../../domain/src/index.js";
import { newcomerTurns } from "../../kernel/src/visitor/living-turn.js";
import { runCommand } from "../../simulator/cli/args.js";
import { readPackDirectory } from "../../simulator/cli/pack-source.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { pinVisitorSeed, writePack } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { livingCommands } from "../src/living-checks.js";
import { visitorPack } from "../src/visitor-pack.js";

const root = resolve(import.meta.dirname, "../../..");
const crop = "beacon.larder";
const tank = "beacon.cistern";
type Pack = Awaited<ReturnType<typeof visitorPack>>;

async function pack(kind: "ship" | "tavern") {
  const dir = await mkdtemp(resolve(tmpdir(), kind));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const { manifest: bytes, resources: source } = await readPackDirectory(
    resolve(root, "examples/world-packs/shared-lighthouse"),
  );
  const resources = { ...source };
  const manifest = decodeResource(bytes, "manifest.json") as Json;
  manifest.cognitiveSeeds = [];
  delete resources["cognition/memory.json"];
  const supply = kind === "ship" ? "oxygen" : "ale";
  for (const entry of [...manifest.policies, ...manifest.archetypes]) {
    const path = entry.path;
    const data = decodeResource(resources[path]!, path) as Json;
    if (path === "policies/visitors.json") {
      data.spaces.find((s: Json) => s.id === "beacon.hall").name =
        kind === "ship" ? "Greenhouse" : "Taproom";
      data.entities.find((e: Json) => e.id === crop).name =
        kind === "ship" ? "Bean vine" : "Grain bin";
      data.entities.find((e: Json) => e.id === tank).name =
        kind === "ship" ? "Oxygen tank" : "Ale barrel";
    } else if (path === "archetypes/cistern.json") {
      data.components["clockgrove.resource"].state = {
        kind: supply,
        quantity: 0,
        capacity: 4,
      };
    } else if (path === "policies/behavior.json") {
      data.policy.amounts = {
        schemaVersion: 1,
        kinds: [
          {
            kind: supply,
            one: `unit of ${supply}`,
            many: `units of ${supply}`,
            mass: 1,
            splits: true,
            archetypeId: "beacon.cistern-kind@1",
          },
        ],
      };
      if (kind === "ship") {
        data.policy.environment.wetThreshold = 4200;
        data.policy.dryingPerInterval = 100;
        data.policy.ecology = {
          schemaVersion: 1,
          perishables: [],
          plants: [
            {
              objectId: crop,
              growingLightBands: ["bright"],
              stages: [
                { name: "green", thresholdMs: 0n },
                { name: "ripe", thresholdMs: 100n, yield: { quantity: 1 } },
              ],
            },
          ],
        };
      }
    } else continue;
    resources[path] = encodeResource(data);
    entry.sha256 = await sha256Hex(resources[path]);
  }
  await writePack(dir, await pinVisitorSeed({ manifest, resources, dependencyArtifacts: [] }));
  return dir;
}

function look({ state, policy }: Pick<Pack, "state" | "policy">) {
  const turn = newcomerTurns(state, policy, "beacon.hall").next().value;
  if (!turn?.ok) throw Error("missing look");
  return decodeAnswer(turn.answer);
}
async function vocabulary(dir: string) {
  const commands = livingCommands(new Map(), async () => {
    throw Error("unexpected walkthrough");
  });
  return (await runCommand(["pack", "visible", "--pack", dir], commands)).result;
}

it("shows soil, bare plants and stores only in sight and reports their changes", async () => {
  const ship = await pack("ship");
  const { state, policy } = await visitorPack(ship);
  function snapshot(stage: number, wetness: number, food: number, gas: number): WorldState {
    return {
      ...state,
      ecology: {
        ...state.ecology!,
        plants: state.ecology!.plants.map((p) => ({
          ...p,
          stage,
          growingMs: stage ? 100n : 0n,
          wetness,
        })),
      },
      entities: state.entities.map((e) =>
        e.resource && (e.objectId === crop || e.objectId === tank)
          ? { ...e, resource: { ...e.resource, quantity: e.objectId === crop ? food : gas } }
          : e,
      ),
    };
  }
  const reading = (subject: string, fact: string, value: string, words: string) => ({
    subject,
    fact,
    value,
    words,
    senses: ["sight"],
  });
  const {
    wetThreshold: _wet,
    discomfortThreshold: _discomfort,
    ...environment
  } = policy.growthPolicy!.environment!;
  const defaults = { ...policy, growthPolicy: { ...policy.growthPolicy!, environment } };
  expect(look({ state: snapshot(0, 2999, 0, 0), policy: defaults }).visibleFacts).toContainEqual(
    reading(crop, "soil", "dry", "The soil is dry."),
  );
  expect(look({ state: snapshot(0, 3000, 0, 0), policy: defaults }).visibleFacts).toContainEqual(
    reading(crop, "soil", "wet", "The soil is wet."),
  );
  const young = look({ state: snapshot(0, 4199, 0, 0), policy });
  expect(young.visibleFacts).toContainEqual(reading(crop, "soil", "dry", "The soil is dry."));
  expect(young.visibleFacts).toContainEqual(reading(tank, "store", "empty", "Its store is empty."));
  expect(young.visibleFacts?.some((f) => f.fact === "harvest")).toBe(false);
  const ripe = look({ state: snapshot(1, 4199, 1, 2), policy });
  expect(ripe.visibleFacts).toContainEqual(
    reading(tank, "store", "partly full", "Its store is partly full."),
  );
  expect(ripe.visibleFacts).toContainEqual(
    reading(crop, "store", "not empty", "Its store is not empty."),
  );
  const picked = snapshot(1, 4200, 0, 4);
  const after = look({ state: picked, policy });
  expect(after.visibleFacts).toEqual(
    expect.arrayContaining([
      reading(crop, "soil", "wet", "The soil is wet."),
      reading(crop, "harvest", "bare", "It is picked bare."),
      reading(crop, "growth", "ripe", "It is at the ripe stage."),
      reading(crop, "store", "empty", "Its store is empty."),
      reading(tank, "store", "full", "Its store is full."),
    ]),
  );
  expect(buildView(after, ripe)?.since?.states).toEqual(
    expect.arrayContaining([
      "Bean vine: The soil is wet.",
      "Bean vine: It is picked bare.",
      "Oxygen tank: Its store is full.",
    ]),
  );
  expect(buildView(ripe, after)?.since?.states).toContain(
    "no longer visible at Bean vine: It is picked bare.",
  );
  // A lazy advance moves the clock while the plant still holds its last wet reading.
  const dried = look({
    state: {
      ...picked,
      simulationTime: (picked.simulationTime + 60_000n) as WorldState["simulationTime"],
    },
    policy,
  });
  expect(dried.visibleFacts).toContainEqual(reading(crop, "soil", "dry", "The soil is dry."));
  expect(buildView(dried, after)?.since?.states).toContain("Bean vine: The soil is dry.");
  const bounded = ["empty", "partly full", "full"];
  expect(await vocabulary(ship)).toMatchObject({
    things: {
      [crop]: { soil: ["dry", "wet"], harvest: ["bare"], store: ["empty", "not empty"] },
      [tank]: { store: bounded },
    },
  });
  const tavern = await pack("tavern");
  const ale = await visitorPack(tavern);
  const lid = (open: boolean, quantity = 0) =>
    look({
      state: {
        ...ale.state,
        entities: ale.state.entities.map((e) =>
          e.objectId === tank && e.resource ? { ...e, resource: { ...e.resource, quantity } } : e,
        ),
      },
      policy: {
        ...ale.policy,
        mobility: {
          acceptsGifts: [],
          bindings: [],
          archetypes: [{ id: "beacon.cistern-kind", mobility: "anchored", container: { open } }],
        },
      },
    });
  expect(
    lid(false)
      .visibleFacts?.filter((f) => f.subject === tank)
      .map((f) => f.fact),
  ).toEqual(["lid"]);
  expect(lid(true).visibleFacts).toContainEqual(
    reading(tank, "store", "empty", "Its store is empty."),
  );
  expect(buildView(lid(true, 4), lid(true))?.since?.states).toContain(
    "Ale barrel: Its store is full.",
  );
  expect(await vocabulary(resolve(root, "worlds/wickerfold"))).toMatchObject({
    things: {
      "wick.crop-bettany": { soil: ["dry", "wet"], harvest: ["bare"] },
      "wick.barrel-lane": { store: bounded },
      "wick.can-green-1": { store: bounded },
      "wick.well": { store: ["empty", "not empty"] },
    },
  });
  const owned: WorldState = {
    ...picked,
    entities: picked.entities.map((e) =>
      e.objectId === crop
        ? {
            ...e,
            ownership: {
              owner: { kind: "persona", personaId: decodeOpaqueId("another", "WorldPersonaId") },
              by: "claim",
              since: state.simulationTime,
            },
          }
        : e,
    ),
  };
  expect(
    look({ state: owned, policy })
      .visibleFacts?.filter((f) => f.subject === crop)
      .map((f) => f.fact),
  ).toEqual(["owner", "soil", "harvest", "growth"]);
  const privateLook = (p: Pack["policy"]) =>
    look({ state: picked, policy: p }).visibleFacts?.filter((f) =>
      ["soil", "harvest", "store"].includes(f.fact),
    ) ?? [];
  expect(
    privateLook({
      ...policy,
      facts: [
        { subject: crop, fact: "soil", value: "wet", secret: true },
        { subject: crop, fact: "harvest", value: "bare", secret: true },
        { subject: tank, fact: "amount", value: 4, secret: true },
      ],
    }),
  ).toEqual([]);
  expect(
    privateLook({ ...policy, spaces: policy.spaces.map((s) => ({ ...s, dark: true })) }),
  ).toEqual([]);
  expect(
    privateLook({
      ...policy,
      entities: policy.entities.map((e) => ({ ...e, discoverBy: "touch" })),
    }),
  ).toEqual([]);
});
