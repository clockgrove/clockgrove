import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { type Json, sha256Hex } from "./lamp-hall.js";
import { buildVisitorWorldSource } from "./visitor-world.js";
import { editVisitorPolicy, writePack } from "./winnability.js";

/** The private climb uses play time and no autonomous rules, as in the installed pack checks. */
export async function privateLighthouseSource(perceptions = false, keepRules = false) {
  const source = await buildVisitorWorldSource(perceptions);
  if (!keepRules) {
    for (const { path } of source.manifest.rules) delete source.resources[path];
    source.manifest.rules = [];
  }
  const clock = "policies/clock.json";
  source.resources[clock] = encodeResource({
    ...(decodeResource(source.resources[clock]!, clock) as object),
    time: "play",
  });
  source.manifest.policies.find((p: Json) => p.path === clock).sha256 = await sha256Hex(
    source.resources[clock],
  );
  return source;
}

export async function lighthouseGameSource(route: "gallery" | "tower" | "hammer") {
  const gallery = { id: "charts", worth: 1, when: { is: "player-in", space: "beacon.gallery" } };
  const light = { id: "light", worth: 1, when: { is: "player-in", space: "beacon.tower" } };
  const tool = { id: "tool", worth: 1, when: { is: "player-holds", thing: "beacon.hammer" } };
  const points = route === "gallery" ? [gallery] : [route === "hammer" ? tool : gallery, light];
  const goal =
    route === "gallery"
      ? "Reach the chart gallery."
      : route === "hammer"
        ? "Take the hammer and reach the lantern room."
        : "Visit the gallery and lantern room.";
  const source = await privateLighthouseSource();
  return editVisitorPolicy(source, (policy) => ({
      ...policy,
      livingOnly: true,
      sharedGuests: true,
      maximumPlayers: 1,
      ...(route === "tower" && {
        spaces: policy.spaces.map(({ denyEntry: _deny, ...space }) => ({
          ...space,
          exits: space.exits.filter(({ name }) => name === "north" || name === "up"),
        })),
        mobility: {
          ...policy.mobility,
          archetypes: policy.mobility!.archetypes.map((a) => ({ ...a, mobility: "anchored" })),
        },
      }),
      games: [
        {
          id: "climb",
          name: "Lighthouse",
          about: goal,
          space: "beacon.hall",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          score: { name: "Points", points },
          endings: [
            {
              id: route,
              name: "Climb complete",
              how: goal,
              says: "You made it.",
              result: "win",
              when: { is: "score", atLeast: points.length },
              world: "stops",
            },
          ],
        },
      ],
    }));
}
export async function writePrivateLighthouse(path: string, route: Parameters<typeof lighthouseGameSource>[0]) {
  await writePack(path, await lighthouseGameSource(route));
}
