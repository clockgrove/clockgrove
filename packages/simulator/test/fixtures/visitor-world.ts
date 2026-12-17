import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeResource, encodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { type FixtureSource, type Json, sha256Hex } from "./lamp-hall.js";

/** Materialize the visitor variant without changing the original hall's conformance inputs. */
export async function buildVisitorWorldSource(): Promise<FixtureSource> {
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
    ...(await write("policies/visitors.json", policy)),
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
  manifest.expectedSeedProjectionHash =
    "7777bf6c7150ae7bf5fac756a38f134e62622917ced8646617de5244c8d482b8";
  return source;
}
