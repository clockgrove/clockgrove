import { previewSeedProjection } from "@clockgrove/simulator";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";

type Doc = Record<string, unknown>;

/** The lighthouse with its keeper and its pilot both in the hall, who go where they are sent, and players with a notebook. */
export async function ordersSource() {
  const source = await buildVisitorWorldSource();
  const { manifest, resources } = source;
  const rewrite = async (path: string, change: (doc: Doc) => object) => {
    const bytes = encodeResource(change(decodeResource(resources[path]!, path) as Doc));
    resources[path] = bytes;
    const entries = [...manifest.policies, ...manifest.actors];
    entries.find((entry: { path: string }) => entry.path === path).sha256 = await sha256Hex(bytes);
  };
  const manner = { heeds: ["go", "take"] };
  await rewrite("policies/visitors.json", (policy) => ({
    ...policy,
    notebook: true,
    knowHow: [
      {
        id: "knots",
        name: "tying knots",
        opens: [{ use: "pry", targetId: "beacon.chest" }],
        readIn: ["beacon.desk"],
      },
    ],
    entities: (policy.entities as { id: string }[]).map((entity) =>
      ["beacon.master", "beacon.pilot"].includes(entity.id) ? { ...entity, manner } : entity,
    ),
  }));
  await rewrite("actors/pilot.json", (pilot) => ({
    ...pilot,
    placement: { ...(pilot.placement as object), space: { id: "beacon.hall", version: 1 } },
  }));
  const seed = await previewSeedProjection(source, { sha256: sha256Hex });
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  manifest.expectedSeedProjectionHash = seed.value.actual;
  return source;
}
