import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { loadPack } from "../conformance/pack-source.js";
import { type FixtureSource, type Json, sha256Hex } from "./lamp-hall.js";
import { editVisitorPolicy } from "./winnability.js";

async function update(source: FixtureSource, list: string, path: string, value: Json) {
  source.resources[path] = encodeResource(value);
  const entry = { id: value.id, path, sha256: await sha256Hex(source.resources[path]!), version: 1 };
  const entries: Json[] = source.manifest[list];
  const index = entries.findIndex((existing) => existing.path === path);
  if (index < 0) entries.push(entry);
  else entries[index] = entry;
}

/**
 * The expedition's map as a humming cave for two visitors. A lantern lies in the daylit hut, the
 * entry. Below it the mouth and the seep are dark, and the stairs beyond are closed. The stone lies
 * hidden in the seep, found by touch only in the dark. Putting it on the hut's shelf wins, so a win
 * needs the light to pass the mouth, the found stone, and bringing it to the entry.
 */
export async function hummingCaveSource() {
  const source = (await loadPack(join(import.meta.dirname, "expedition")))
    .source as unknown as FixtureSource;
  const containment = "clockgrove.containment";
  const component = (capacity: number) => ({
    [containment]: { type: containment, version: 1, state: { kind: "object", capacity } },
  });
  source.manifest.components.push({ type: containment, version: 1 });
  await update(source, "archetypes", "archetypes/portable.json", {
    components: component(1),
    id: "cave.portable",
    traits: [],
    version: 1,
  });
  await update(source, "archetypes", "archetypes/shelf.json", {
    components: component(4),
    id: "cave.shelf-kind",
    traits: [],
    version: 1,
  });
  const actor = (path: string) => decodeResource(source.resources[path]!, path) as Json;
  const stone = actor("actors/stone.json");
  stone.placement.space.id = "cave.seep";
  await update(source, "actors", "actors/stone.json", stone);
  await update(source, "actors", "actors/shelf.json", {
    ...actor("actors/lantern.json"),
    archetype: { id: "cave.shelf-kind", version: 1 },
    id: "cave.shelf",
  });
  return editVisitorPolicy(source, ({ game: _expedition, ...policy }) => ({
    ...policy,
    entities: [
      ...policy.entities.map((item) =>
        item.id === "cave.stone" ? { ...item, discoverBy: "touch" } : item,
      ),
      { id: "cave.shelf", name: "shelf", description: "A shelf by the hut door." },
    ],
    // The way back up is marked, so only the way down needs the light or a remembered passage.
    spaces: policy.spaces.map((space) =>
      space.id === "cave.mouth" || space.id === "cave.seep"
        ? {
            ...space,
            dark: true,
            exits: space.exits.map((exit) =>
              exit.name === "hut" || exit.name === "mouth" ? { ...exit, lit: true } : exit,
            ),
          }
        : space.id === "cave.stairs"
          ? { ...space, denyEntry: "The stairs are flooded." }
          : space,
    ),
    stateConditions: [
      {
        entityId: "cave.stone",
        state: "found",
        actions: ["touch"],
        dark: true,
        reason: "Feel for it in the dark.",
      },
    ],
    mobility: {
      archetypes: [
        { id: "cave.portable", mobility: "world" },
        { id: "cave.shelf-kind", mobility: "anchored", container: { open: true } },
      ],
      acceptsGifts: [],
      bindings: [
        {
          policyId: "cave-carry",
          policyVersion: "1",
          scopeType: "world",
          scopeId: "fixture.expedition",
          rules: {
            pickup: "allow",
            drop: "allow",
            give: "allow",
            moveWithinSpace: "allow",
            crossSpace: "allow",
            placeInContainer: "allow",
            removeFromContainer: "allow",
          },
        },
        // The lantern and the stone are put down only by leaving with them, which keeps the search
        // small; the shelf holds the stone alone.
        {
          policyId: "cave-lantern",
          policyVersion: "1",
          scopeType: "object",
          scopeId: "cave.lantern",
          rules: { drop: "deny", give: "deny", placeInContainer: "deny" },
        },
        {
          policyId: "cave-stone",
          policyVersion: "1",
          scopeType: "object",
          scopeId: "cave.stone",
          rules: { drop: "deny", give: "deny" },
        },
      ],
    },
    game: {
      visitors: { maximum: 2 },
      points: [
        {
          id: "home",
          when: { kind: "put", objectId: "cave.stone", containerId: "cave.shelf" },
        },
      ],
      win: { points: ["home"] },
    },
  }));
}

export async function writeHummingCave(path: string) {
  const { manifest, resources } = await hummingCaveSource();
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
}
