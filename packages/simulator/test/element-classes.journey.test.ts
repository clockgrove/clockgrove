// test-tier: 0
// test-seconds: 1
// test-claim: pack build asks a model once per new material for its element class, records it as a
//   proposal it never touches again, matches no words, and names the materials no class sorts
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeResource,
  encodeResource,
  lintWorldPack,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import { PACK_COMMANDS } from "../cli/commands/pack.js";
import { packPorts } from "../cli/ports.js";
import { temporaryDirectory } from "./cli/helpers.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource, writePack } from "./fixtures/winnability.js";

const fact = (subject: string, value: string) => ({
  subject: `beacon.${subject}`,
  fact: "material",
  status: "confirmed",
  value,
});

it("sorts each material once with the author's model and leaves the rest alone, saying so", async () => {
  const { manifest, resources, ...rest } = await lighthouseSource((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) => ({ ...entity, proper: true })),
  }));
  const path = "policies/behavior.json";
  const behavior = decodeResource(resources[path]!, path) as Json;
  behavior.policy.amounts = {
    schemaVersion: 1,
    kinds: [],
    materials: ["woodland moss", "ironwood", "spun starlight"].map((id) => ({ id })),
  };
  resources[path] = encodeResource(behavior);
  manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(resources[path]);
  manifest.expectedSeedProjectionHash =
    "5c59bf2bb952ae2b486141894318575d5f67541c710f80e6519485408d06c481";
  const scratch = await temporaryDirectory();
  const pack = join(scratch.path, "pack");
  await writePack(pack, { ...rest, manifest, resources });
  const write = (extra: object) =>
    writeFile(join(pack, "manifest.json"), JSON.stringify({ ...manifest, ...extra }));
  const recorded = async () => JSON.parse(await readFile(join(pack, "manifest.json"), "utf8"));
  const facts = [
    fact("axe-01", "woodland moss"),
    fact("chair", "ironwood"),
    fact("chest", "ironwood"),
    fact("glass", "spun starlight"),
  ];
  const command = PACK_COMMANDS.get("pack build")!;
  let builds = 0;
  const build = async () => {
    const { refusal, result } = await command.run({
      "--pack": pack,
      "--out": join(scratch.path, `${++builds}.artifact`),
    });
    expect(refusal).toBeNull();
    return result as { artifact: unknown; unsortedMaterials?: string[] };
  };
  const asked: { material: string; classes: { name: string }[] }[] = [];
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    asked.push(request);
    // The model has no answer for one of them.
    return Response.json({ class: request.material === "ironwood" ? "wood" : "sparkle" });
  });
  try {
    await write({ facts });
    // Without a model no material is guessed from its words, and the build names them all.
    expect((await build()).unsortedMaterials).toEqual([
      "ironwood",
      "spun starlight",
      "woodland moss",
    ]);
    expect(asked).toEqual([]);
    expect(await recorded()).not.toHaveProperty("elementClasses");

    vi.stubEnv("MATERIAL_SORT_URL", "https://model.example/sort");
    // The author sealed one already: the build asks about the other two, once each.
    const moss = { material: "woodland moss", status: "sealed", class: "tinder" };
    // The authored rows already decide the living projection.
    await write({ facts, elementClasses: [moss] });
    const sorted = await build();
    expect(asked.map(({ material }) => material)).toEqual(["ironwood", "spun starlight"]);
    expect(asked[0]!.classes.map(({ name }) => name)).toEqual([
      "tinder",
      "cloth",
      "wood",
      "wax",
      "leather",
      "hard",
    ]);
    expect(sorted.unsortedMaterials).toEqual(["spun starlight"]);
    expect((await recorded()).elementClasses).toEqual([
      { class: "wood", material: "ironwood", status: "proposed" },
      { material: "spun starlight", status: "proposed" },
      moss,
    ]);
    expect(await build()).toEqual(sorted);
    expect(asked).toHaveLength(2);

    const source = { ...rest, resources, manifest: await recorded() };
    const validated = await validateWorldPack(source, packPorts);
    if (!validated.ok) throw new Error(validated.error.message);
    expect(lintWorldPack(validated.value)).toEqual([
      {
        code: "MATERIAL_UNSORTED",
        path: "manifest.elementClasses",
        message:
          'no element class sorts "spun starlight"; fire, water, heat and cold leave it alone',
      },
    ]);
    // A confirmed entry must say its class.
    source.manifest.elementClasses[1].status = "confirmed";
    expect(await validateWorldPack(source, packPorts)).toMatchObject({
      ok: false,
      error: { code: "MALFORMED_SOURCE", path: "manifest.elementClasses[1].class" },
    });
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await scratch.dispose();
  }
});
