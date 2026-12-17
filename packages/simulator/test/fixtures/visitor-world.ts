import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeResource, encodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { type FixtureSource, type Json, sha256Hex } from "./lamp-hall.js";

/** Materialize the visitor variant without changing the original hall's conformance inputs. */
export async function buildVisitorWorldSource(perceptions = false): Promise<FixtureSource> {
  const directory = join(WORLDS_ROOT, "fixture");
  const { source } = await loadPack(directory);
  const { manifest, resources } = source;
  const read = (path: string) => decodeResource(resources[path]!, path) as Json;
  const write = async (path: string, value: unknown) => {
    const bytes = encodeResource(value);
    resources[path] = bytes;
    return { path, version: 1, sha256: await sha256Hex(bytes) };
  };
  const policy = parseVisitorPolicy(
    decodeResource(await readFile(join(directory, "visitors.json")), "visitors.json"),
  );
  manifest.policies.push({
    id: "beacon.visitors",
    ...(await write("policies/visitors.json", perceptions ? {
      ...policy,
      eventPhrasing: [
        { type: "containment.removed", text: "{target} drops {actor}. {actorDescription}" },
        { type: "containment.transferred", text: "A".repeat(4096) },
      ],
    } : policy)),
  });
  if (perceptions) manifest.policies.push({
    id: "beacon.perception",
    ...(await write("policies/perception.json", {
      type: "clockgrove.perception-policy",
      schemaVersion: 1,
      actors: ["beacon.master", "beacon.pilot"],
      modality: "sight",
      modalities: {},
      policy: {
        version: 3,
        modalities: [
          { modality: "sight", range: 20000 },
          { modality: "sound", range: 20000 },
        ],
        viewers: [],
        subscribers: [],
        attention: [],
        occlusions: [],
        access: [],
      },
    })),
  });
  for (const { id } of policy.spaces) {
    if (id === "beacon.hall") continue;
    const space = read("spaces/hall.json");
    space.id = id;
    space.frame.frameId = id;
    space.regions[0].frameId = id;
    space.regions[0].regionId = id;
    manifest.spaces.push({ id, ...(await write(`spaces/${id}.json`, space)) });
  }
  for (const [actor, destination] of [["pilot", "beacon.gallery"], ["lamp", "beacon.tower"]]) {
    const path = `actors/${actor}.json`;
    const resource = read(path);
    resource.placement.space.id = destination;
    const entry = manifest.actors.find((item: Json) => item.path === path);
    entry.sha256 = (await write(path, resource)).sha256;
  }
  const type = "clockgrove.containment";
  manifest.components.push({ type, version: 1 });
  if (perceptions) {
  const keeperPath = "archetypes/keeper.json";
  const keeper = read(keeperPath);
  keeper.components[type] = { type, version: 1, state: { kind: "object", capacity: 1 } };
  manifest.archetypes.find((item: Json) => item.path === keeperPath).sha256 = (
    await write(keeperPath, keeper)
  ).sha256;
  }
  for (const name of ["hammer", "desk", "chair", "chest", "axe-01"]) {
    const id = `beacon.${name}`;
    const archetype = { id: `${id}-kind`, version: 1 };
    const state = { kind: "object", capacity: name === "chest" ? 4 : 1 };
    const definition = {
      ...archetype,
      traits: [],
      components: { [type]: { type, version: 1, state } },
    };
    manifest.archetypes.push({
      id: archetype.id,
      ...(await write(`archetypes/${name}.json`, definition)),
    });
    const actor = { ...read("actors/larder.json"), id, archetype };
    manifest.actors.push({ id, ...(await write(`actors/${name}.json`, actor)) });
  }
  manifest.id = "clockgrove.visitor-world";
  manifest.expectedSeedProjectionHash = perceptions
    ? "37d08d159b94f68064f0769616d5267e42d17ea3ccdd24683e5b64e1fa0b2d6a"
    : "7777bf6c7150ae7bf5fac756a38f134e62622917ced8646617de5244c8d482b8";
  return source;
}
