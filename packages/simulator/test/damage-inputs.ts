import { decodeOpaqueId } from "@clockgrove/contracts";
import { decodeResource, encodeResource, type PlainFactRecord } from "@clockgrove/world-pack-sdk";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";
import { editVisitorPolicy, lighthouseSource } from "./fixtures/winnability.js";

const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const pickup = { kind: "pickup", objectId: hammer } as const;
const blow = (targetId: string) => ({ kind: "hit", toolId: hammer, targetId }) as const;
export const chairInputs = [pickup, blow("beacon.chair")] as const;
export const collapseInputs = [
  pickup,
  blow("beacon.p3"),
  blow("beacon.p3"),
  blow("beacon.p3"),
] as const;

const fact = (subject: string, name: string, value: PlainFactRecord["value"]) =>
  ({ subject, fact: name, status: "confirmed", value }) as PlainFactRecord;

// A hammer of iron, a wicker chest, an oak settle, a pine desk already cracked, a glass, and a
// heavy load of grain, which is loose matter. Visitors know how to mend wood.
const CHAIR_FACTS: PlainFactRecord[] = [
  fact("beacon.axe-01", "mass", 21000),
  fact("beacon.axe-01", "material", "grain"),
  fact("beacon.chair", "mass", 6000),
  fact("beacon.chair", "material", "oak"),
  fact("beacon.chair", "size", "two-person"),
  fact("beacon.chest", "mass", 2000),
  fact("beacon.chest", "material", "wicker"),
  fact("beacon.chest", "size", "two-person"),
  fact("beacon.desk", "condition", "cracked"),
  fact("beacon.desk", "mass", 30000),
  fact("beacon.desk", "material", "pine"),
  fact("beacon.glass", "mass", 200),
  fact("beacon.glass", "material", "glass"),
  fact("beacon.hammer", "mass", 3000),
  fact("beacon.hammer", "material", "iron"),
  fact("visitor", "mends", ["wood"]),
];

const hall = "beacon.hall";
const gallery = "beacon.gallery";
const tower = "beacon.tower";

// A 40-part building, every part oak: [id, kind, place, mass kg, bears kg, rests on, joined to].
// The gallery floor F weighs 640 kg with all it carries and rests on beams A and B, each bearing
// 400 kg: A alone cannot bear it. A rests on posts p1 and p2, either of which bears all of A
// (380 kg); B rests on p3 alone. So p1 is a redundant post and p3 is the right one.
type Row = [string, string, string, number, number, string[], string[]];
export const ROWS: Row[] = [
  ...["p1", "p2", "p3", "p4", "p5", "p6"].map((id): Row => [id, "post", hall, 40, 400, [], []]),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n): Row => [`h${n}`, "panel", hall, 30, 100, [], []]),
  ["hd1", "door", hall, 20, 100, [], ["h1"]],
  ["hd2", "door", hall, 20, 100, [], ["h2"]],
  ["a", "beam", hall, 60, 400, ["p1", "p2"], []],
  ["b", "beam", hall, 60, 400, ["p3"], []],
  ["e", "beam", hall, 60, 400, ["p5", "p6"], []],
  ["f", "floor", gallery, 80, 600, ["a", "b"], []],
  ["g", "floor", gallery, 80, 300, ["e"], []],
  ["q1", "post", gallery, 40, 200, ["f"], []],
  ["q2", "post", gallery, 40, 200, ["f"], []],
  ...[1, 2, 3, 4, 5, 6].map((n): Row => [`w${n}`, "panel", gallery, 30, 50, ["f"], []]),
  ["q3", "post", gallery, 40, 200, ["g"], []],
  ["w7", "panel", gallery, 30, 50, ["g"], []],
  ["d", "door", gallery, 20, 100, [], ["w1"]],
  ["d2", "door", gallery, 20, 100, [], ["w7"]],
  ["c", "beam", gallery, 60, 250, ["q1", "q2"], []],
  ["t", "floor", tower, 80, 200, ["c"], []],
  ...[1, 2, 3, 4].map((n): Row => [`x${n}`, "panel", tower, 30, 50, ["t"], []]),
  ["xd", "door", tower, 20, 100, [], ["x1"]],
];
const full = (id: string) => `beacon.${id}`;
const FACTS: PlainFactRecord[] = [
  ...ROWS.flatMap(([id, , , mass]) => [
    { subject: full(id), fact: "mass", status: "confirmed", value: mass * 1000 } as const,
    { subject: full(id), fact: "material", status: "confirmed", value: "oak" } as const,
  ]),
  { subject: "beacon.hammer", fact: "mass", status: "confirmed", value: 3000 },
  { subject: "beacon.hammer", fact: "material", status: "confirmed", value: "iron" },
];

export async function buildingSource(mode: "living" | "turn" = "living") {
  const source = await buildVisitorWorldSource();
  const { manifest, resources } = source;
  const write = async (path: string, value: unknown) => {
    const bytes = encodeResource(value);
    resources[path] = bytes;
    return { path, version: 1, sha256: await sha256Hex(bytes) };
  };
  const larder = decodeResource(resources["actors/larder.json"]!, "actors/larder.json") as Json;
  for (const [id, , space] of ROWS) {
    const archetype = { id: `${full(id)}-kind`, version: 1 };
    const state = { kind: "object", capacity: 1 };
    const kind = {
      ...archetype,
      traits: [],
      components: {
        "clockgrove.containment": { type: "clockgrove.containment", version: 1, state },
      },
    };
    manifest.archetypes.push({ id: archetype.id, ...(await write(`archetypes/${id}.json`, kind)) });
    const actor = {
      ...larder,
      id: full(id),
      archetype,
      placement: { ...larder.placement, space: { id: space, version: 1 } },
    };
    manifest.actors.push({ id: full(id), ...(await write(`actors/${id}.json`, actor)) });
  }
  manifest.facts = FACTS.sort((x, y) =>
    `${x.subject} ${x.fact}` < `${y.subject} ${y.fact}` ? -1 : 1,
  );
  await editVisitorPolicy(source, (policy) => ({
    ...policy,
    entities: [
      ...policy.entities,
      ...ROWS.map(([id, kind]) => ({
        id: full(id),
        name: `${kind} ${id}`,
        description: `An oak ${kind}.`,
      })),
    ],
    ...supports(
      mode,
      ROWS.map(([id, part, , , bears, restsOn, joinedTo]) => ({
        id: full(id),
        part,
        bears: bears * 1000,
        ...(restsOn.length && { restsOn: restsOn.map(full) }),
        ...(joinedTo.length && { joinedTo: joinedTo.map(full) }),
      })),
    ),
  }));
  return source;
}

function supports(mode: "living" | "turn", structure: unknown) {
  return mode === "living"
    ? { structure, maximumPlayers: 2 }
    : { game: { structure, visitors: { maximum: 2 } } };
}

type Entity = Parameters<Parameters<typeof lighthouseSource>[0]>[0]["entities"][number];
export async function chairSource(
  rules: Record<string, unknown>,
  facts: readonly PlainFactRecord[] = [],
  edit: (entity: Entity) => Entity = (entity) => entity,
  carrying = false,
  open: readonly string[] = [],
) {
  const source = await buildVisitorWorldSource();
  const replaced = (entry: PlainFactRecord) =>
    facts.some(({ subject, fact }) => subject === entry.subject && fact === entry.fact);
  const key = ({ subject, fact }: PlainFactRecord) => `${subject}\u0000${fact}`;
  source.manifest.facts = [...CHAIR_FACTS.filter((entry) => !replaced(entry)), ...facts]
    .filter((entry) => entry.value !== undefined)
    .sort((a, b) => (key(a) < key(b) ? -1 : 1));
  await editVisitorPolicy(source, (policy) => ({
    ...policy,
    ...(carrying && { carrying: true as const }),
    entities: policy.entities.map(edit),
    ...rules,
    mobility: {
      ...policy.mobility!,
      archetypes: [
        ...policy.mobility!.archetypes.map((kind) =>
          open.includes(kind.id) ? { ...kind, container: { open: true } } : kind,
        ),
        { id: "beacon.glass-kind", mobility: "world" as const },
      ],
    },
  }));
  return source;
}
