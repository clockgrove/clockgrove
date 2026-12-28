import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";

type Doc = Record<string, unknown>;

/**
 * The lighthouse with a dog in its gallery, and a keeper who takes an axe, will not give up the
 * chair and does some of what it is asked: by the pack's facts and manner, and nothing else.
 */
export async function charactersSource(perceptions = false) {
  const source = await buildVisitorWorldSource(perceptions);
  const { manifest, resources } = source;
  const rewrite = async (path: string, change: (doc: Doc) => object) => {
    const bytes = encodeResource(change(decodeResource(resources[path]!, path) as Doc));
    resources[path] = bytes;
    const entries = [...manifest.policies, ...manifest.archetypes];
    entries.find((entry: { path: string }) => entry.path === path).sha256 = await sha256Hex(bytes);
  };
  const says: Record<string, object> = {
    "beacon.master": { manner: { wants: ["beacon.axe-01"], heeds: ["go", "give"] } },
    "beacon.pilot": { name: "Dog", description: "An old grey dog with one torn ear." },
    "beacon.hammer": { name: "Rope", description: "A rope with a loop at one end." },
    "beacon.glass": { name: "Ham", description: "A ham bone with meat on it." },
  };
  await rewrite("policies/visitors.json", (policy) => ({
    ...policy,
    entities: (policy.entities as { id: string }[]).map((entity) => ({
      ...entity,
      ...says[entity.id],
    })),
    // The lantern room is up a ladder.
    spaces: (policy.spaces as { exits: { name: string }[] }[]).map((space) => ({
      ...space,
      exits: space.exits.map((exit) =>
        exit.name === "up" ? { ...exit, way: { climb: true } } : exit,
      ),
    })),
    carrying: true,
    mobility: {
      ...(policy.mobility as { archetypes: object[] }),
      archetypes: [
        ...(policy.mobility as { archetypes: object[] }).archetypes,
        { id: "beacon.glass-kind", mobility: "world" },
      ],
    },
  }));
  await rewrite("archetypes/pilot.json", (kind) => ({
    ...kind,
    components: {},
    traits: [{ id: "beacon.needs", version: 1 }],
  }));
  manifest.facts = [
    { subject: "beacon.glass", fact: "feeds", value: 500 },
    { subject: "beacon.glass", fact: "food", value: "meat" },
    { subject: "beacon.hammer", fact: "serves", value: "lead" },
    { subject: "beacon.pilot-kind", fact: "eats", value: ["meat"] },
    { subject: "beacon.pilot-kind", fact: "hands", value: 0 },
    { subject: "beacon.pilot-kind", fact: "led", value: "comes" },
  ].map((fact) => ({ ...fact, status: "confirmed" }));
  manifest.expectedSeedProjectionHash =
    "d0e27c56f62b8167e02a2810304dbecba55c538059c7708f67869a1d7e435eca";
  return source;
}
