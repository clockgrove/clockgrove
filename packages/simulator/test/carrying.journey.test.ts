import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { decideVisitorMobility } from "@clockgrove/kernel";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { refusal as caveRefusal } from "../src/cave-commands.js";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAnswer,
  type PlayableGameSession,
  seedGenesis,
} from "../src/index.js";
import { ordinarySnapshot } from "../src/private-game.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
type Policy = ReturnType<typeof parseVisitorPolicy>;
type Exit = Policy["spaces"][number]["exits"][number];

const WAYS: Record<string, NonNullable<Exit["way"]>> = {
  north: { width: "wide" },
  east: { width: "tight" },
  up: { climb: true },
  south: { bears: 5000 },
};
const FACTS: [string, string, unknown][] = [
  ["visitor", "hands", 3],
  ["visitor", "strength", "ordinary"],
  ["beacon.keeper-kind", "hands", 0],
  ["beacon.hammer", "mass", 3000],
  ["beacon.hammer", "size", "hand"],
  ["beacon.glass", "mass", 9000],
  ["beacon.glass", "size", "armful"],
  ["beacon.chest", "mass", 20000],
  ["beacon.chest", "size", "two-person"],
  ["beacon.chest", "moves", "rolled"],
  ["beacon.chest", "bears", 11000],
  ["beacon.chair", "mass", 20000],
  ["beacon.chair", "size", "hand"],
  ["beacon.gallery", "footing", "rough"],
];

async function play(carrying: boolean) {
  const source = await lighthouseSource(
    (policy): Policy => ({
      ...policy,
      ...(carrying && { carrying: true as const }),
      game: { visitors: { maximum: 2 } },
      spaces: policy.spaces.map(({ denyEntry: _closed, ...space }) => ({
        ...space,
        exits: space.exits.map((exit) => {
          const way = WAYS[exit.name];
          return way ? { ...exit, way } : exit;
        }),
      })),
      mobility: {
        ...policy.mobility!,
        archetypes: [
          ...policy.mobility!.archetypes.map((kind) =>
            kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" as const } : kind,
          ),
          { id: "beacon.glass-kind", mobility: "world", container: { open: true } },
        ],
      },
    }),
  );
  source.manifest.facts = FACTS.map(([subject, fact, value]) => ({
    subject,
    fact,
    status: "confirmed",
    value,
  })).sort((a, b) =>
    a.subject === b.subject ? (a.fact < b.fact ? -1 : 1) : a.subject < b.subject ? -1 : 1,
  );
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const path = "policies/visitors.json";
  const policy = {
    ...parseVisitorPolicy(decodeResource(source.resources[path]!, path)),
    spaceDefinitions: validated.value.spaces,
    facts: validated.value.facts!,
  };
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const world = createPrivateGameWorld({ state: seeded.value.bundle.state, policy }, issuer);
  const ada = world.start(issuer);
  const joined = world.join(issuer, ada);
  if (!joined.ok) throw new Error(joined.refusal.reason);
  return { ada, bo: joined.session, policy };
}

function actor(session: PlayableGameSession) {
  // A thing in a container keeps the handle the visitor first saw it by.
  const handles = new Map<string, ObjectId>();
  const named = (answer: GameAnswer, name: string) => {
    for (const thing of [...(answer.look.ok ? answer.look.entities : []), ...answer.inventory])
      handles.set(thing.name, thing.id);
    return handles.get(name)!;
  };
  return {
    take: (name: string) => session.act({ kind: "pickup", objectId: named(session.read(), name) }),
    drop: (name: string) => session.act({ kind: "drop", objectId: named(session.read(), name) }),
    put: (name: string, into: string) =>
      session.act({
        kind: "put",
        objectId: named(session.read(), name),
        containerId: named(session.read(), into),
      }),
    go: (exit: string) => session.act({ kind: "move", exit }),
  };
}

const refused = (answer: GameAnswer) =>
  answer.refusal && [answer.refusal.code, answer.refusal.reason];
const heavy = {
  band: "heavy",
  words:
    "You are heavily laden: you move noisily, cannot climb and cannot squeeze through a tight way.",
  effects: { noise: "loud", climb: false, squeeze: false },
};

it("weighs what a body holds by its hands and strength, and refuses too much with a way out", async () => {
  const { ada: session, bo: second, policy } = await play(true);
  const [ada, bo] = [actor(session), actor(second)];

  // Every visitor has the one visitor body: Bo, lifting what Ada will, feels it the same.
  bo.take("Hammer");
  expect(bo.take("Glass").load).toEqual(heavy);
  bo.drop("Glass");
  expect(bo.drop("Hammer").load?.band).toBe("easy");
  bo.go("north");
  bo.go("up");

  // Bags, baskets and carts are ordinary things that hold what fits, by size and by mass.
  expect(ada.take("Hammer").load).toEqual({
    band: "easy",
    words: "You carry what you have easily.",
    effects: { noise: "quiet", climb: true, squeeze: true },
  });
  expect(ada.put("Hammer", "Chest").refusal).toBeUndefined();
  ada.take("Glass");
  expect(refused(ada.put("Glass", "Chest"))).toEqual([
    "does-not-fit",
    "The chest would not hold the weight of the glass as well. You could keep holding it.",
  ]);
  expect(refused(ada.put("Chest", "Glass"))).toEqual([
    "does-not-fit",
    "The chest is too big to go in the glass. You could leave it where it is.",
  ]);
  expect(refused(ada.take("Chest"))).toEqual([
    "too-much",
    "The chest is too much for you to carry: your hands are full. You could put down the glass first.",
  ]);
  ada.drop("Glass");
  // A cart rolls: a quarter of its 23 kg is felt, but a way bears all of it.
  expect(ada.take("Chest").load?.band).toBe("easy");
  expect(refused(ada.go("east"))).toEqual([
    "too-wide",
    "The chest needs a wide way, and east is not. You could put down the chest first.",
  ]);
  expect(refused(ada.go("north"))).toEqual([
    "no-footing",
    "The chest will not roll on the rough ground beyond north. You could put down the chest first.",
  ]);
  ada.drop("Chest");

  // Heavily laden: no squeezing through a tight way, no climbing, and loud enough to be heard.
  ada.take("Hammer");
  expect(ada.take("Glass").load).toEqual(heavy);
  expect(refused(ada.take("Chair"))).toEqual([
    "too-much",
    "The chair is too much for you to carry: it is too heavy with what you already carry. You could put down the glass first.",
  ]);
  expect(refused(ada.go("east"))).toEqual([
    "too-laden",
    "You are too heavily laden to squeeze through east. You could put down the glass first.",
  ]);

  // Characters follow the same rule: the keeper's kind has no hands to take the glass with.
  const snapshot = ordinarySnapshot(session.snapshot());
  const holder = snapshot.possessions[0]!.holder;
  if (holder.kind !== "persona") throw new Error("expected Ada's things");
  const give = decideVisitorMobility(
    policy,
    snapshot,
    { ...snapshot, personaId: holder.personaId, roles: [], presentPersonas: [] },
    {
      kind: "give",
      objectId: decodeOpaqueId("beacon.glass", "ObjectId"),
      recipient: { kind: "character", objectId: decodeOpaqueId("beacon.master", "ObjectId") },
    },
  );
  expect(give.ok || [give.code, give.reason]).toEqual([
    "too-much",
    "They cannot carry the glass as well. You could keep it instead.",
  ]);

  const heard = second.perceptions().length;
  expect(ada.go("north").refusal).toBeUndefined();
  expect(
    second
      .perceptions()
      .slice(heard)
      .map(({ perception }) => perception),
  ).toEqual([{ kind: "heard", text: "You hear someone heavily laden moving nearby." }]);
  expect(refused(ada.go("up"))).toEqual([
    "too-laden",
    "You are too heavily laden to climb up. You could put down the glass first.",
  ]);

  // A passage bears only so much, read against what the visitor really carries.
  ada.drop("Hammer");
  expect(refused(ada.go("south"))).toEqual([
    "too-heavy-for-way",
    "South would not bear all you carry. You could put down the glass first.",
  ]);
  // The cave game's weight guard reads the same rule.
  const guard = { from: "x", exit: "south", refusal: "Too heavy.", maximumLoad: 5000 };
  expect(caveRefusal(guard, () => false, 9000, [], 0)).toBe("Too heavy.");
  expect(caveRefusal(guard, () => false, 5000, [], 0)).toBeUndefined();
});

it("leaves carrying out of a world that does not ask for it", async () => {
  const { ada: session } = await play(false);
  const ada = actor(session);
  ada.take("Hammer");
  const answer = ada.take("Glass");
  expect(answer.refusal).toBeUndefined();
  expect(answer.load).toBeUndefined();
  expect(ada.go("north").refusal).toBeUndefined();
  expect(ada.go("up").refusal).toBeUndefined();
});
