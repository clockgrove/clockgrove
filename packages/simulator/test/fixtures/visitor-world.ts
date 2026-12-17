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
  manifest.id = "clockgrove.visitor-world";
  manifest.expectedSeedProjectionHash =
    "7df82551882f2ef9fae7f51756db786690de4dd33d335bc8d9c784496cc56435";
  return source;
}
