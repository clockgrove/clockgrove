import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeResource, encodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { previewSeedProjection } from "../../src/index.js";
import { type FixtureSource, type Json, sha256Hex } from "./lamp-hall.js";
import { buildVisitorWorldSource } from "./visitor-world.js";

export async function lighthouseSource(
  edit: (policy: ReturnType<typeof parseVisitorPolicy>) => unknown,
) {
  return editVisitorPolicy(await buildVisitorWorldSource(), edit);
}

export async function editVisitorPolicy(
  source: FixtureSource,
  edit: (policy: ReturnType<typeof parseVisitorPolicy>) => unknown,
) {
  const { manifest, resources } = source;
  const policyPath = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(resources[policyPath]!, policyPath));
  resources[policyPath] = encodeResource(edit(policy));
  manifest.policies.find((p: Json) => p.path === policyPath).sha256 = await sha256Hex(
    resources[policyPath],
  );
  const seed = await previewSeedProjection(source, { sha256: sha256Hex });
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  manifest.expectedSeedProjectionHash = seed.value.actual;
  return source;
}

export async function writeLighthouseGame(
  path: string,
  game: unknown,
  layout: "cyclic" | "trap" | "forward" | "forward-with-desk-strikes",
  stateConditions?: ReturnType<typeof parseVisitorPolicy>["stateConditions"],
  opening?: string,
) {
  const forward = layout === "forward" || layout === "forward-with-desk-strikes";
  const { manifest, resources } = await lighthouseSource((policy) => ({
    ...policy,
    game,
    ...(stateConditions && { stateConditions }),
    ...(opening && { opening }),
    // An anchored hammer can still strike the desk forever. Keep the one-shot glass strike.
    entities: policy.entities.map((item) => {
      if (layout !== "forward" || item.id !== "beacon.desk") return item;
      const { visitorUses: _visitorUses, ...desk } = item;
      return desk;
    }),
    mobility: {
      ...policy.mobility,
      archetypes: policy.mobility!.archetypes.map((a) =>
        !forward && a.id === "beacon.hammer-kind" ? a : { ...a, mobility: "anchored" },
      ),
    },
    spaces: policy.spaces.map((s) => {
      if (forward)
        return { ...s, exits: s.exits.filter(({ name }) => name === "north" || name === "up") };
      return layout === "trap" && s.id === "beacon.gallery" ? { ...s, exits: [] } : s;
    }),
  }));
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
}
