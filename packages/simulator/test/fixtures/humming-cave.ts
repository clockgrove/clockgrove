import { engineMap } from "./engine-map.js";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { buildLampHallSource, type FixtureSource, type Json, sha256Hex } from "./lamp-hall.js";
import { editVisitorPolicy, writePack } from "./winnability.js";

async function update(source: FixtureSource, list: string, path: string, value: Json) {
  source.resources[path] = encodeResource(value);
  const entry = {
    id: value.id,
    path,
    sha256: await sha256Hex(source.resources[path]!),
    version: 1,
  };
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
export async function shelfMap() {
  const source = await engineMap();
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
        { id: "cave.shelf-kind", mobility: "anchored", container: { open: true, placement: "on" } },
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
  }));
}

export async function hummingCaveSource() {
  const source = await shelfMap();
  const clock = "policies/clock.json";
  const policy = decodeResource(source.resources[clock]!, clock) as Json;
  source.resources[clock] = encodeResource({ ...policy, time: "play" });
  source.manifest.policies.find((entry: Json) => entry.path === clock).sha256 = await sha256Hex(
    source.resources[clock],
  );
  const baseline = await buildLampHallSource();
  const behavior = "policies/behavior.json";
  source.resources[behavior] = baseline.resources[behavior]!;
  source.manifest.policies.push(
    baseline.manifest.policies.find((entry: Json) => entry.path === behavior),
  );
  const mode = "clockgrove.conversation-mode";
  source.manifest.components.push({ type: mode, version: 1 });
  await update(source, "archetypes", "archetypes/resident.json", {
    components: { [mode]: { type: mode, version: 1, state: { mode: "interpreted" } } },
    id: "cave.resident",
    traits: [],
    version: 1,
  });
  const shelf = decodeResource(source.resources["actors/shelf.json"]!, "actors/shelf.json") as Json;
  await update(source, "actors", "actors/hermit.json", {
    ...shelf,
    archetype: { id: "cave.resident", version: 1 },
    id: "cave.hermit",
  });
  const senses = "policies/perception.json";
  source.resources[senses] = encodeResource({
    type: "clockgrove.perception-policy",
    schemaVersion: 1,
    actors: ["cave.hermit"],
    modality: "sight",
    modalities: {},
    policy: {
      version: 3,
      access: [],
      attention: [],
      modalities: [
        { modality: "sight", range: 1000 },
        { modality: "sound", range: 1000 },
      ],
      occlusions: [],
      subscribers: [],
      viewers: [],
    },
  });
  source.manifest.policies.push({
    id: "cave.perception",
    path: senses,
    sha256: await sha256Hex(source.resources[senses]!),
    version: 1,
  });
  const home = { is: "thing-inside", thing: "cave.stone", container: "cave.shelf" };
  return editVisitorPolicy(source, (policy) => ({
    ...policy,
    livingOnly: true,
    entities: [
      ...policy.entities,
      {
        id: "cave.hermit",
        name: "hermit",
        article: "the",
        description: "She sits by the shelf with one ear to the rock.",
        unavailable: "Put the stone on my shelf, and I'll sleep again.",
        manner: {
          knew: [
            { question: "Where is the stone?", answer: "In the seep. It hides from any light." },
          ],
        },
      },
    ],
    mobility: {
      ...policy.mobility!,
      archetypes: [...policy.mobility!.archetypes, { id: "cave.resident", mobility: "anchored" }],
    },
    sharedGuests: true,
    maximumPlayers: 2,
    standingSounds: [{
      id: "hum",
      spaceId: "cave.seep",
      radius: 1,
      silentWhenBurningIn: ["cave.seep"],
      description: "A low hum.",
      stopped: "The hum stops.",
      returned: "The hum returns.",
    }],
    games: [
      {
        id: "humming",
        name: "Humming Cave",
        space: "cave.hut",
        start: { on: "world" },
        about: "Bring the humming stone home to the shelf.",
        players: { min: 1, max: 2 },
        score: {
          name: "Treasures",
          points: [
            { id: "hum", worth: 1, when: { is: "sound-returned", sound: "hum" } },
            { id: "home", worth: 1, when: home },
          ],
        },
        endings: [
          {
            id: "home",
            name: "Home",
            how: "Put the stone on the shelf.",
            says: "The stone hums on the shelf.",
            who: "any",
            result: "win",
            others: "win",
            when: home,
          },
        ],
      },
    ],
  }));
}

export async function writeHummingCave(path: string) {
  await writePack(path, await hummingCaveSource());
}
