import { engineMap } from "./engine-map.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeResource, encodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { previewSeedProjection } from "../../src/genesis.js";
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
  return pinVisitorSeed(source);
}

export async function pinVisitorSeed(source: FixtureSource) {
  const seed = await previewSeedProjection(source, { sha256: sha256Hex });
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  source.manifest.expectedSeedProjectionHash = seed.value.actual;
  return source;
}

export async function writePack(path: string, { manifest, resources }: FixtureSource) {
  for (const [name, bytes] of Object.entries(resources)) {
    const file = join(path, "resources", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(path, "manifest.json"), encodeResource(manifest));
}

/**
 * The expedition's map as an ordinary game for `maximum` visitors who can carry the lantern and the
 * stone. "cave": a hum in the hut, heard three places down, is silenced by a light burning there;
 * only the lantern is carried.
 * "trap": the gallery is dark and its stone is found by touch, felt for only in the dark, or by
 * `found` when given; dropping it wins. "carry": the trap with the stone in plain sight. `deny`
 * names a persona a binding forbids to pick anything up. "gift": reaching the mouth wins, the
 * lantern cannot leave the hut and guest-2 can neither take, drop nor stow a thing, so the lantern
 * handed to them holds them in the hut. `group`, there, lays the stone in the hut too, seen in the
 * light only as that group.
 */
export async function writeSharedCave(
  path: string,
  variant: "cave" | "trap" | "carry" | "gift",
  maximum = 2,
  {
    found = ["touch"],
    deny,
    group,
    alike,
  }: { found?: string[]; deny?: string; group?: string; alike?: boolean } = {},
) {
  const source = await engineMap();
  // A thing a visitor carries is an object in the world's containment.
  const archetypePath = "archetypes/portable.json";
  const containment = "clockgrove.containment";
  const portable = decodeResource(source.resources[archetypePath]!, archetypePath) as Json;
  portable.components = {
    [containment]: { type: containment, version: 1, state: { kind: "object", capacity: 1 } },
  };
  source.resources[archetypePath] = encodeResource(portable);
  source.manifest.components.push({ type: containment, version: 1 });
  source.manifest.archetypes.find((a: Json) => a.path === archetypePath).sha256 = await sha256Hex(
    source.resources[archetypePath],
  );
  if (group) {
    // The stone lies in the hut too, seen in the light only as `group`.
    const stonePath = "actors/stone.json";
    const stone = decodeResource(source.resources[stonePath]!, stonePath) as Json;
    stone.placement.space.id = "cave.hut";
    source.resources[stonePath] = encodeResource(stone);
    source.manifest.actors.find((a: Json) => a.path === stonePath).sha256 = await sha256Hex(
      source.resources[stonePath],
    );
  }
  const gift = variant === "gift";
  const trap = variant !== "cave" && !gift;
  const hidden = variant === "trap";
  const edited = await editVisitorPolicy(
    source,
    ({ game: _expedition, ...policy }) => ({
      ...policy,
      mobility: {
        archetypes: [{ id: "cave.portable", mobility: gift && !alike ? "space" : "world" }],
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
          ...(gift
            ? [
                {
                  policyId: "cave-full-hands",
                  policyVersion: "1",
                  scopeType: "persona",
                  scopeId: "guest-2",
                  rules: {
                    pickup: "deny",
                    drop: "deny",
                    placeInContainer: "deny",
                    // `alike` holds the lantern in the hut by guest-2's own rule instead.
                    ...(alike && { crossSpace: "deny" }),
                  },
                },
              ]
            : []),
          ...(deny
            ? [
                {
                  policyId: "cave-hands",
                  policyVersion: "1",
                  scopeType: "persona",
                  scopeId: deny,
                  rules: { pickup: "deny" },
                },
              ]
            : []),
        ],
      },
      ...(gift
        ? {
            entities: policy.entities.flatMap((item) =>
              item.id === "cave.lantern" ? [item] : group ? [{ ...item, group }] : [],
            ),
            // `alike` names the mouth as the hut is named, two rooms the visitor tells apart only by id.
            ...(alike && {
              spaces: policy.spaces.map((space) =>
                space.id === "cave.mouth"
                  ? { ...space, name: policy.spaces.find(({ id }) => id === "cave.hut")!.name }
                  : space,
              ),
            }),
            game: {
              visitors: { maximum },
              points: [{ id: "out", when: { kind: "moved", spaceId: "cave.mouth" } }],
              win: { points: ["out"] },
            },
          }
        : trap
        ? {
            // Without the lantern the visitors cannot light the gallery, and the search stays small.
            entities: policy.entities.flatMap((item) =>
              item.id === "cave.stone" ? [hidden ? { ...item, discoverBy: "touch" } : item] : [],
            ),
            ...(hidden && {
              spaces: policy.spaces.map((space) =>
                space.id === "cave.gallery" ? { ...space, dark: true } : space,
              ),
              stateConditions: [
                {
                  entityId: "cave.stone",
                  state: "found",
                  actions: found,
                  dark: true,
                  reason: "Feel for it in the dark.",
                },
              ],
            }),
            game: {
              visitors: { maximum },
              points: [{ id: "home", when: { kind: "drop", objectId: "cave.stone" } }],
              win: { points: ["home"] },
            },
          }
        : {
            // The stone plays no part in the hum, so only the lantern is a visitor's to carry.
            entities: policy.entities.filter((item) => item.id === "cave.lantern"),
            standingSounds: [
              {
                id: "hum",
                spaceId: "cave.hut",
                radius: 3,
                silentWhenBurningIn: ["cave.hut"],
                description: "A low hum.",
                stopped: "The hum stops.",
                returned: "The hum returns.",
              },
            ],
            game: {
              visitors: { maximum },
              points: [{ id: "quiet", when: { kind: "sound-stopped", soundId: "hum" } }],
              win: { points: ["quiet"] },
            },
          }),
    }),
  );
  await writePack(path, edited);
}

export async function writeLighthouseGame(
  path: string,
  game: unknown,
  layout: "cyclic" | "trap" | "forward" | "forward-with-desk-strikes",
  stateConditions?: ReturnType<typeof parseVisitorPolicy>["stateConditions"],
  opening?: string,
  facts?: readonly object[],
) {
  const forward = layout === "forward" || layout === "forward-with-desk-strikes";
  const source = await buildVisitorWorldSource();
  if (facts) source.manifest.facts = facts;
  await editVisitorPolicy(source, (policy) => ({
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
  await writePack(path, source);
}
