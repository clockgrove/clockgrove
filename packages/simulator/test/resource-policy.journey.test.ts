import { decodeResource, encodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts } from "../src/index.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";

it("pins only opted-in resource senses and rejects duplicates", async () => {
  const source = await buildVisitorWorldSource(true);
  const ports = createSimulatorPackPorts({ sha256: sha256Hex });
  const original = await validateWorldPack(source, ports);
  if (!original.ok) throw new Error(JSON.stringify(original.error));
  expect(original.value.behaviorPolicy).not.toHaveProperty("resourcePerception");

  const path = "policies/perception.json";
  const declaration = decodeResource(source.resources[path]!, path) as Json;
  const entry = source.manifest.policies.find((item: Json) => item.path === path);
  const validate = async (resourceModalities: string[]) => {
    const bytes = encodeResource({ ...declaration, resourceModalities });
    source.resources[path] = bytes;
    entry.sha256 = await sha256Hex(bytes);
    return validateWorldPack(source, ports);
  };
  const enabled = await validate(["sight"]);
  if (!enabled.ok) throw new Error(JSON.stringify(enabled.error));
  expect(enabled.value.behaviorPolicy?.resourcePerception).toMatchObject({
    actors: ["beacon.master", "beacon.pilot"],
    modalities: ["sight"],
    policy: {
      version: 3,
      modalities: [
        { modality: "sight", range: 20000 },
        { modality: "sound", range: 20000 },
      ],
    },
  });
  expect(await validate(["sight", "sight"])).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY", path: expect.stringMatching(/\.resourceModalities$/) },
  });
});
