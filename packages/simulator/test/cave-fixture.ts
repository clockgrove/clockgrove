import { join } from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { loadPack } from "./conformance/pack-source.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";
import { editVisitorPolicy } from "./fixtures/winnability.js";

/** Bring the singing stone back to the hut and set it down. */
export async function caveFixture() {
  const { source } = await loadPack(join(import.meta.dirname, "fixtures/engine-expedition"));
  const { manifest, resources } = source;
  const type = "clockgrove.containment";
  manifest.components.push({ type, version: 1 });
  const read = (path: string) => decodeResource(resources[path]!, path) as Json;
  async function change(path: string, value: Json) {
    resources[path] = encodeResource(value);
    return sha256Hex(resources[path]!);
  }
  const portable = "archetypes/portable.json";
  manifest.archetypes[0].sha256 = await change(portable, {
    ...read(portable),
    components: { [type]: { type, version: 1, state: { kind: "object", capacity: 1 } } },
  });
  const clock = "policies/clock.json";
  manifest.policies.find((p: Json) => p.path === clock).sha256 = await change(clock, {
    ...read(clock),
    time: "play",
  });
  // Use the lamp-hall fixture’s baseline needs rates and equal weights.
  const behavior = "policies/behavior.json";
  manifest.policies.push({
    id: "cave.behavior",
    version: 1,
    path: behavior,
    sha256: await change(behavior, {
      type: "clockgrove.world-behavior-policy",
      policy: {
        schemaVersion: 1,
        version: "cave-1",
        decisionIntervalMs: read(clock).decisionIntervalMs,
        hungerPerInterval: 100,
        wetnessPerInterval: 100,
        dryingPerInterval: 100,
        hungerWeight: 5000,
        shelterWeight: 5000,
      },
    }),
  });
  const lamp = "cave.lantern";
  const stone = "cave.stone";
  const home = "cave.hut";
  const template = read("actors/lantern.json");
  manifest.actors = [];
  for (const [name, room] of [
    ["lantern", "hut"],
    ["key", "hut"],
    ["stone", "mouth"],
    ["slate", "mouth"],
    ["fork", "seep"],
    ["pin", "mouth"],
    ["gate", "stairs"],
  ] as const) {
    const id = "cave." + name;
    const path = "actors/" + name + ".json";
    const sha256 = await change(path, {
      ...template,
      id,
      placement: { ...template.placement, space: { id: "cave." + room, version: 1 } },
    });
    manifest.actors.push({ id, path, version: 1, sha256 });
  }
  manifest.facts = [
    { subject: lamp, fact: "heat", status: "confirmed", value: "burning" },
    { subject: lamp, fact: "material", status: "confirmed", value: "wood" },
  ];
  manifest.elementClasses = [{ material: "wood", status: "confirmed", class: "wood" }];
  const deposited = {
    is: "all",
    of: [
      { is: "thing-in", thing: stone, space: home },
      { is: "not", of: { is: "player-holds", thing: stone } },
    ],
  };
  return editVisitorPolicy(source, (policy) => ({
    ...policy,
    sharedGuests: true,
    livingOnly: true,
    steppedOutBody: "out",
    maximumPlayers: 2,
    spaces: policy.spaces.map((room) =>
      room.id === "cave.ledge" ? { ...room, dark: true } : room,
    ),
    entities: manifest.actors.map(({ id }: Json) => {
      const name =
        id === stone ? "singing stone" : id === "cave.slate" ? "grey stone" : id.slice(5);
      return { id, name, description: id.slice(5) };
    }),
    mobility: {
      archetypes: [{ id: "cave.portable", mobility: "world" }],
      acceptsGifts: [],
      bindings: [
        {
          policyId: "cave-carry",
          policyVersion: "1",
          scopeType: "world",
          scopeId: manifest.id,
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
      ],
    },
    standingSounds: [
      {
        id: "hum",
        entityId: stone,
        radius: 1,
        description: "A low hum.",
        stopped: "The hum stops.",
        returned: "The hum returns.",
      },
    ],
    fastenings: [
      {
        id: "gate",
        kind: "lock",
        on: { spaceId: "cave.stairs", exit: "ledge" },
        keyId: "cave.key",
        withstands: 60,
      },
    ],
    game: { fire: true },
    games: [
      {
        id: "stone",
        name: "The singing stone",
        about: "Bring the singing stone home.",
        players: { min: 1, max: 2 },
        start: { on: "world" },
        space: home,
        score: { name: "Treasures", points: [{ id: "home", worth: 1, when: deposited }] },
        hints: [
          {
            point: "home",
            nudge: "Listen for the stone.",
            pointer: "Search the cave mouth.",
            answer: "Bring the singing stone from the mouth and drop it in the hut.",
          },
        ],
        endings: [
          {
            id: "home",
            name: "Home",
            how: "Set the singing stone down in the hut.",
            says: "The stone sings in the hut.",
            result: "win",
            who: "all",
            when: deposited,
          },
        ],
      },
    ],
  }));
}
