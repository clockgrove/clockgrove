import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { loadPack } from "../conformance/pack-source.js";
import { type Json, sha256Hex } from "./lamp-hall.js";

/** Borrow only the six rooms and initial placements. Engine tests supply their own rules. */
export async function engineMap(expedition = false) {
  const { source } = await loadPack(join(import.meta.dirname, "expedition"));
  const { manifest, resources } = source;
  const read = (path: string) => decodeResource(resources[path]!, path) as Json;
  const replace = async (table: string, path: string, value: Json) => {
    resources[path] = encodeResource(value);
    manifest[table].find((entry: Json) => entry.path === path).sha256 = await sha256Hex(
      resources[path]!,
    );
  };
  for (const [table, path] of [
    ["actors", "actors/oil.json"],
    ["actors", "actors/warden.json"],
    ["archetypes", "archetypes/resident.json"],
    ["policies", "policies/perception.json"],
    ["archetypes", "archetypes/vessel.json"],
    ["policies", "policies/behavior.json"],
  ] as const) {
    manifest[table] = manifest[table].filter((entry: Json) => entry.path !== path);
    delete resources[path];
  }
  manifest.components = [];
  manifest.actors.sort((a: Json, b: Json) => a.id.localeCompare(b.id));
  const lamp = read("actors/lantern.json");
  lamp.archetype.id = "cave.portable";
  lamp.overrides = [];
  await replace("actors", "actors/lantern.json", lamp);
  await replace("archetypes", "archetypes/portable.json", {
    ...read("archetypes/portable.json"),
    components: {},
  });
  const { time: _, ...clock } = read("policies/clock.json");
  await replace("policies", "policies/clock.json", { ...clock, epoch: 100000n });
  const { type, schemaVersion, entrySpaceId, entities, spaces } = read("policies/visitors.json");
  await replace("policies", "policies/visitors.json", {
    type,
    schemaVersion,
    entrySpaceId,
    entities: entities.filter((e: Json) => e.id !== "cave.oil" && e.id !== "cave.warden"),
    spaces: spaces.map(({ dark: _, ...space }: Json) => space),
    ...(expedition && {
      game: {
        expedition: {
          capacity: 6,
          darkWarning: "The air tastes of metal.",
          goal: "Bring the humming stone home to the hut.",
          hazard: "cave.gallery",
          lightId: "cave.lantern",
          litWarning: "The flame gutters.",
          retreat: "Bad air! Head back to the ledge.",
          source: "cave.seep",
          treasureId: "cave.stone",
          urgent: "Leave now or die.",
        },
      },
    }),
  });
  // The original engine fixture's pinned projection, independent of today's seed code.
  manifest.version = "1.0.0";
  manifest.expectedSeedProjectionHash =
    "2d2f0e5af4f41512d614081791ae3a7a64a707d2100720a44c693575540ce3b8";
  return source;
}
