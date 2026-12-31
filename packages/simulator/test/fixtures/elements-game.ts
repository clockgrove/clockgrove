import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import type { PlainFactRecord } from "@clockgrove/world-pack-sdk";
import { previewSeedProjection } from "../../src/index.js";
import { sha256Hex } from "./lamp-hall.js";
import { lighthouseSource } from "./winnability.js";

const ports = { sha256: sha256Hex };
const id = (name: string) => decodeOpaqueId(`beacon.${name}`, "ObjectId");
// The lighthouse's things, renamed for what this journey makes of them.
const NAMES: Record<string, string> = {
  "beacon.hammer": "Lantern",
  "beacon.axe-01": "Rag",
  "beacon.glass": "Jug",
  "beacon.cistern": "Bucket",
  "beacon.larder": "Seal",
  "beacon.chair": "Stool",
  "beacon.chest": "Crate",
};
export const [lantern, rag, jug, bucket, seal, stool, crate, desk] = [
  "hammer",
  "axe-01",
  "glass",
  "cistern",
  "larder",
  "chair",
  "chest",
  "desk",
].map(id) as [ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId, ObjectId];

export type Fact = [
  subject: string,
  fact: string,
  value: PlainFactRecord["value"],
  status?: "sealed",
];

// The element class the author confirmed for each material these journeys use; "moss" has none.
const CLASSES = {
  beeswax: "wax",
  brass: "hard",
  clay: "hard",
  glass: "hard",
  hemp: "cloth",
  linen: "cloth",
  oak: "wood",
  pine: "wood",
  straw: "tinder",
  tin: "hard",
};

/** The lighthouse with these plain facts, rules and names, its hammer a lantern. */
export async function elementSource(
  facts: readonly Fact[],
  rules: Record<string, unknown> = {},
  names: Record<string, string> = {},
) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) => ({
      ...entity,
      ...((names[entity.id] ?? NAMES[entity.id]) && { name: names[entity.id] ?? NAMES[entity.id] }),
      ...(entity.id === "beacon.hammer" && { light: { flame: true, heat: true } }),
    })),
    mobility: {
      ...policy.mobility!,
      archetypes: [
        ...policy.mobility!.archetypes,
        ...["glass"].map((kind) => ({
          id: `beacon.${kind}-kind`,
          mobility: "world",
        })),
      ],
    },
    ...rules,
  }));
  source.manifest.facts = facts
    .map(([subject, fact, value, status]) => ({
      subject: subject === "visitor" ? subject : `beacon.${subject}`,
      fact,
      status: status ?? "confirmed",
      value,
    }))
    .sort((a, b) =>
      a.subject === b.subject ? (a.fact < b.fact ? -1 : 1) : a.subject < b.subject ? -1 : 1,
    );
  source.manifest.elementClasses = Object.entries(CLASSES).map(([material, name]) => ({
    material,
    status: "confirmed",
    class: name,
  }));
  const seed = await previewSeedProjection(source, ports);
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  source.manifest.expectedSeedProjectionHash = seed.value.actual;
  return source;
}
