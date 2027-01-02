import { buildWorldPack } from "@clockgrove/world-pack-sdk";
import { describe, expect, it } from "vitest";
import { cliPorts } from "../cli/ports.js";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import {
  buildLampHallSource,
  type FixtureOptions,
  type FixtureSource,
  type Json,
  reorderSource,
  sha256Hex,
} from "./fixtures/lamp-hall.js";
import { buildSectionHallSource, type SectionHallOptions } from "./fixtures/section-hall.js";

// Pack conformance seeds and verifies every committed pack. This file keeps what no committed pack
// reaches: seeding a reordered source byte-identically and the published seedGenesis refusal codes.

const ports = { sha256: sha256Hex };

async function prepared(source: FixtureSource) {
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`fixture build failed: ${JSON.stringify(built.error)}`);
  return { source, artifact: built.value.artifact };
}

async function refusal(input: unknown) {
  const result = await seedGenesis(input, ports);
  if (result.ok) throw new Error("expected a refusal");
  return { code: result.error.code, path: result.error.path };
}

const lamp = async (options: FixtureOptions) =>
  refusal(await prepared(await buildLampHallSource(options)));
const section = async (edit: NonNullable<SectionHallOptions["edit"]>) =>
  refusal(await prepared(await buildSectionHallSource({ edit })));
const firstSeed = (docs: Record<string, unknown>): Json => docs["cognition/first.json"] as Json;

describe("seedGenesis", () => {
  it("seeds a reordered source (manifest lists, cognitive seeds, resources) into identical bytes", async () => {
    const { source, artifact } = await prepared(await buildSectionHallSource());
    const original = await seedGenesis({ artifact, source }, ports);
    const reordered = await seedGenesis(
      { artifact, source: reorderSource(await buildSectionHallSource()) },
      ports,
    );
    if (!original.ok || !reordered.ok) throw new Error("seeding refused");
    expect(Array.from(reordered.value.bytes)).toEqual(Array.from(original.value.bytes));
  });

  it("refuses with the published codes and paths", async () => {
    const { source, artifact } = await prepared(await buildLampHallSource());
    expect(await refusal(null)).toEqual({ code: "MALFORMED_INPUT", path: "input" });
    expect(await refusal({ artifact, source, extra: 1 })).toEqual({
      code: "UNKNOWN_FIELD",
      path: "input.extra",
    });
    expect(
      await refusal({ artifact: { ...artifact, engineCompatibility: ">=2.0.0 <3.0.0" }, source }),
    ).toEqual({
      code: "ENGINE_INCOMPATIBLE",
      path: "artifact.engineCompatibility",
    });
    expect(
      await lamp({
        edit: ({ manifest }) =>
          manifest.seedCommands.push({
            key: "lamp.crate",
            type: "object.create",
            version: 1,
            payload: {
              schemaVersion: 1,
              object: {
                objectId: "lamp.crate",
                archetypeId: "missing.archetype@1",
                spatial: {
                  spaceId: "lamp.hall",
                  pose: { frameId: "frame-ground", frameVersion: 1, coordinates: [0n, 0n] },
                },
                containment: { kind: "object", capacity: 2 },
              },
            },
          }),
      }),
    ).toEqual({ code: "SEED_COMMAND_REFUSED", path: "manifest.seedCommands[2]" });
    expect(
      await lamp({
        edit: ({ docs, manifest }) => {
          delete docs["policies/behavior.json"];
          manifest.policies = manifest.policies.filter(
            (entry: { id: string }) => entry.id !== "lamp.behavior",
          );
        },
      }),
    ).toEqual({ code: "MISSING_BEHAVIOR_POLICY", path: "manifest.policies" });
    expect(
      await section(({ docs }) => delete (docs["actors/child.json"] as Json).lifecycle),
    ).toEqual({
      code: "INVALID_INITIAL_STATE",
      path: "manifest.actors[1]#lifecycle",
    });
    expect(
      await section(({ docs }) => delete (docs["policies/behavior.json"] as Json).policy.utility),
    ).toEqual({
      code: "INVALID_COGNITIVE_SEED",
      path: "manifest.cognitiveSeeds[0]",
    });
    expect(await section(({ docs }) => (firstSeed(docs).entries[0].value = 10001))).toEqual({
      code: "INVALID_COGNITIVE_SEED",
      path: "manifest.cognitiveSeeds[0]#state.scriptedCognition.entries[0].value",
    });
    expect(
      await section(
        ({ docs }) => ((docs["cognition/second.json"] as Json).entries[0].ref = "scripted:b"),
      ),
    ).toEqual({ code: "INVALID_COGNITIVE_SEED", path: "manifest.cognitiveSeeds[1]#entries[0]" });
  });

  it("refuses inconsistent confrontations before seeding a pack with no seed commands", async () => {
    expect(
      await lamp({
        edit: ({ docs, manifest }) => {
          manifest.seedCommands = [];
          const destination = {
            playerTo: "lamp.keeper-two",
            residentTo: "lamp.keeper-two",
            memory: "The gate was held.",
          };
          (docs["policies/behavior.json"] as Json).policy.confrontations = [
            {
              id: "gate",
              kind: "standoff",
              playerId: "lamp.keeper-one",
              residentId: "lamp.missing",
              at: "lamp.keeper-two",
              tell: "The keeper looks away.",
              outcomes: { win: destination, lose: destination },
            },
          ];
        },
      }),
    ).toEqual({ code: "INVALID_INITIAL_STATE", path: "manifest" });
  });

  it("refuses a function value in a seed payload without executing it", async () => {
    const { source, artifact } = await prepared(await buildLampHallSource());
    let called = false;
    const hostile = structuredClone(source.manifest);
    hostile.seedCommands[0].payload.hook = () => {
      called = true;
    };
    expect(await refusal({ artifact, source: { ...source, manifest: hostile } })).toEqual({
      code: "INVALID_SEED_COMMAND",
      path: expect.any(String),
    });
    expect(called).toBe(false);
  });

  it("seeds a pack over a default size limit only with the world owner's raise", async () => {
    // The CLI's ports under the owner's WORLD_PACK_LIMITS configuration carry the raise.
    const raised = cliPorts({ WORLD_PACK_LIMITS: '{"resources":2048}' }).ports;
    expect(raised.packLimits).toEqual({ resources: 2048 });
    const source = await buildLampHallSource({
      edit: ({ docs, manifest }) => {
        for (let n = 0; n < 1100; n++) {
          const path = `traits/t${n}.json`;
          docs[path] = { id: `lamp.t${n}`, version: 1, traits: [], components: {} };
          manifest.traits.push({ id: `lamp.t${n}`, version: 1, path });
        }
      },
    });
    const built = await buildWorldPack(source, createSimulatorPackPorts(raised));
    if (!built.ok) throw new Error(`raised build failed: ${JSON.stringify(built.error)}`);
    const input = { artifact: built.value.artifact, source };
    expect(await refusal(input)).toEqual({ code: "LIMIT_EXCEEDED", path: "source.resources" });
    const seeded = await seedGenesis(input, raised);
    expect(seeded.ok ? "seeded" : seeded.error).toBe("seeded");
  });

  it("refuses a malformed or lowering WORLD_PACK_LIMITS instead of using the defaults", () => {
    expect(cliPorts({}).ports.packLimits).toBeUndefined();
    expect(() => cliPorts({ WORLD_PACK_LIMITS: "2048" })).toThrow(/JSON object/);
    expect(() => cliPorts({ WORLD_PACK_LIMITS: '{"actors":90}' })).toThrow(/unknown limit: actors/);
    expect(() => cliPorts({ WORLD_PACK_LIMITS: '{"resources":256}' })).toThrow(/above 1024/);
    expect(() => cliPorts({ WORLD_PACK_LIMITS: '{"resources":2048.5}' })).toThrow(/above 1024/);
  });
});
