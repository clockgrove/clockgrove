import { join } from "node:path";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import {
  createSimulatorPackPorts,
  type PrivateGameDefinition,
  previewSeedProjection,
  seedGenesis,
} from "../src/index.js";
import { loadPack } from "./conformance/pack-source.js";
import { type Json, sha256Hex } from "./fixtures/lamp-hall.js";

/**
 * A sealed six-room pack, optionally with no return passage from the gallery. `renamed` calls
 * the collector a magpie and the light a glow jar, in ids and names alike.
 */
export async function caveFixture(
  trap = false,
  variant?: "stairs" | "fork" | "recall-trap" | "spent-pin" | "renewal" | "two-gates" | "renamed",
) {
  const { source } = await loadPack(join(import.meta.dirname, "fixtures/expedition"));
  const { manifest, resources } = source;
  const path = "policies/visitors.json";
  const base = parseVisitorPolicy(decodeResource(resources[path]!, path));
  const spentPin = variant === "spent-pin";
  const recallTrap = variant === "recall-trap" || spentPin;
  const renamed = variant === "renamed";
  const lamp = renamed ? "glim" : "lantern";
  const collector = renamed ? "magpie" : "tinker";
  const actors = [
    [lamp, "hut"],
    ["key", spentPin ? "stairs" : "hut"],
    ["stone", recallTrap ? "ledge" : variant === "stairs" ? "stairs" : "mouth"],
    ["slate", recallTrap ? "stairs" : "mouth"],
    ["fork", "seep"],
    ["pin", spentPin ? "ledge" : "mouth"],
    [collector, spentPin ? "ledge" : "mouth"],
    ["hermit", "hut"],
    ["gate", "stairs"],
  ] as const;
  const template = decodeResource(resources["actors/lantern.json"]!, "actors/lantern.json") as Json;
  if (renamed) delete resources["actors/lantern.json"];
  manifest.actors = [];
  for (const [name, room] of actors) {
    const id = `cave.${name}`;
    const path = `actors/${name}.json`;
    const bytes = encodeResource({
      ...template,
      id,
      placement: { ...template.placement, space: { id: `cave.${room}`, version: 1 } },
    });
    resources[path] = bytes;
    manifest.actors.push({ id, path, version: 1, sha256: await sha256Hex(bytes) });
  }
  const stone = variant === "renewal" ? "humming stone" : "singing stone";
  const entities = actors.map(([name]) => ({
    id: `cave.${name}`,
    name: name === "stone" ? stone : name === "slate" ? "grey stone" : name,
    description: name,
    ...(name === "glim" && { name: "glow jar", description: "glow jar" }),
    ...(name === lamp && { light: true }),
    ...((name === "stone" || name === "slate") && { group: "stone" }),
  }));
  const cave = {
    ...(variant === "renewal" && { renewal: "per-visitor" }),
    goal: `Bring the ${stone} home.`,
    lightId: `cave.${lamp}`,
    items: [
      { id: `cave.${lamp}`, weight: 1 },
      { id: "cave.key", weight: 1, ...(spentPin && { sound: "ring" }) },
      { id: "cave.stone", weight: 1, ...((!recallTrap || spentPin) && { sound: "hum" }) },
      { id: "cave.slate", weight: 4 },
      { id: "cave.fork", weight: 1, sound: "ring" },
      { id: "cave.pin", weight: 1 },
    ],
    treasures: recallTrap ? ["cave.stone", "cave.slate"] : ["cave.stone"],
    guards: [
      {
        from: "cave.hut",
        exit: "mouth",
        keyId: spentPin ? `cave.${lamp}` : "cave.key",
        refusal: spentPin ? "Bring the lantern." : "Bring the key.",
      },
      {
        from: "cave.mouth",
        exit: "seep",
        maximumLoad: 3,
        refusal: "Too heavy. Leave something at home.",
      },
      {
        from: "cave.stairs",
        exit: "ledge",
        toolId: recallTrap ? "cave.slate" : variant === "fork" ? "cave.fork" : "cave.key",
        targetId: "cave.gate",
        refusal: recallTrap
          ? "Use the grey stone."
          : variant === "fork"
            ? "Strike the gate with the fork."
            : "Turn the key in the gate.",
      },
      // The same gate also guards the way back, answering to the lantern there.
      ...(variant === "two-gates"
        ? [
            {
              from: "cave.stairs",
              exit: "seep",
              toolId: `cave.${lamp}`,
              targetId: "cave.gate",
              refusal: "Lift the lantern to the gate.",
            },
          ]
        : []),
      ...(variant === "stairs"
        ? [
            {
              from: "cave.seep",
              exit: "stairs",
              maximumLoad: 0,
              refusal: "Cross empty-handed.",
            },
          ]
        : []),
    ],
    decisions: {
      tinker: {
        actorId: `cave.${collector}`,
        fixed: "collect",
        route: spentPin
          ? ["cave.ledge", "cave.seep", "cave.stairs"]
          : recallTrap
            ? ["cave.mouth", "cave.seep"]
            : ["cave.mouth", "cave.seep", "cave.stairs", "cave.seep"],
        choir: "cave.seep",
        trinkets: ["cave.pin"],
      },
      hermit: {
        actorId: "cave.hermit",
        fixed: "request-fork",
        forkId: "cave.fork",
        request: "Find my fork.",
        clue: "Follow the singing.",
      },
    },
  };
  const policy = parseVisitorPolicy({
    ...base,
    entities,
    spaces: base.spaces.map((room) => ({
      ...room,
      ...(room.id === "cave.ledge" && !recallTrap && { dark: true }),
      ...(recallTrap &&
        room.id === "cave.stairs" && { exits: room.exits.filter((e) => e.name === "ledge") }),
      ...(recallTrap && room.id === "cave.ledge" && { exits: [{ name: "seep", to: "cave.seep" }] }),
      ...(trap && room.id === "cave.gallery" && { exits: [] }),
    })),
    game: { cave },
  });
  resources[path] = encodeResource(policy);
  manifest.policies.find((p: Json) => p.path === path).sha256 = await sha256Hex(resources[path]);
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const preview = await previewSeedProjection(source, ports);
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  manifest.expectedSeedProjectionHash = preview.value.actual;
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seed = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seed.ok) throw new Error(JSON.stringify(seed.error));
  const definition: PrivateGameDefinition = {
    state: seed.value.bundle.state,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  };
  return { source, home: decodeOpaqueId(policy.entrySpaceId, "SpaceId"), definition };
}
