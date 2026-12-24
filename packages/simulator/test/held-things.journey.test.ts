// test-tier: 0
// test-seconds: 2
// test-claim: A thing put in an open container shows in each player's look with what holds it,
//  after a win too; a shut container, the dark or another place hides it, and taking it back
//  leaves its holder alone in the look
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type GameAnswer,
  seedGenesis,
} from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

// The lighthouse: the hall (Hammer, Chest and more) north to the gallery. The Chest stands open
// unless `shut`, when a lock opened by the word "mariner" holds it.
const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const chest = decodeOpaqueId("beacon.chest", "ObjectId");
const chestLock = {
  id: "beacon.chest-lock",
  kind: "lock",
  on: { entityId: "beacon.chest" },
  word: "mariner",
  withstands: 30,
};
type Policy = ReturnType<typeof parseVisitorPolicy>;

async function lighthouse({ shut = false, dark = false, win = false } = {}) {
  const source = await lighthouseSource((policy: Policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) =>
      dark && space.id === "beacon.hall" ? { ...space, dark: true } : space,
    ),
    mobility: {
      ...policy.mobility!,
      archetypes: policy.mobility!.archetypes.map((archetype) =>
        archetype.id === "beacon.chest-kind"
          ? { ...archetype, container: { open: !shut } }
          : archetype,
      ),
    },
    game: {
      visitors: { maximum: 2 },
      ...(shut && { fastenings: [chestLock] }),
      ...(win && {
        points: [
          {
            id: "home",
            when: { kind: "put", objectId: "beacon.hammer", containerId: "beacon.chest" },
          },
        ],
        win: { points: ["home"] },
      }),
    },
  }));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: { ...policy, spaceDefinitions: validated.value.spaces },
    },
    issuer,
  );
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  return { ada, bo: joined.session };
}

function done(session: { act(action: GameAction): GameAnswer }, action: GameAction) {
  const answer = session.act(action);
  expect(answer.refusal, JSON.stringify(action)).toBeUndefined();
  return answer;
}

const entry = (answer: GameAnswer, id: string) =>
  answer.look.ok ? answer.look.entities.find((entity) => entity.id === id) : undefined;
const ids = (answer: GameAnswer) =>
  answer.look.ok ? answer.look.entities.map(({ id }) => id) : [];
const pickup = { kind: "pickup", objectId: hammer } as const;
const put = { kind: "put", objectId: hammer, containerId: chest } as const;

it("shows a thing put in an open container in the look, naming its holder, to each player there", async () => {
  const { ada, bo } = await lighthouse();
  done(ada, pickup);
  const answer = done(ada, put);
  expect(answer.inventory).toEqual([]);
  expect(entry(answer, "beacon.hammer")).toMatchObject({
    id: "beacon.hammer",
    name: "Hammer",
    container: { id: "beacon.chest", name: "Chest" },
  });
  expect(entry(bo.read(), "beacon.hammer")?.container).toEqual({
    id: "beacon.chest",
    name: "Chest",
  });
  // The holder itself stays a loose thing of the place.
  expect(entry(answer, "beacon.chest")?.container).toBeUndefined();
});

it("keeps a thing in a shut container out of the look", async () => {
  const { ada, bo } = await lighthouse({ shut: true });
  done(ada, { kind: "unfasten", target: "beacon.chest", word: "mariner" });
  done(ada, pickup);
  done(ada, put);
  const locked = done(ada, { kind: "fasten", target: "beacon.chest", word: "mariner" });
  expect(ids(locked)).toContain("beacon.chest");
  expect(ids(locked)).not.toContain("beacon.hammer");
  expect(ids(bo.read())).not.toContain("beacon.hammer");
});

it("shows nothing held in the dark, nor to a player out of sight", async () => {
  const dark = await lighthouse({ dark: true });
  done(dark.ada, pickup);
  expect(dark.ada.act(put).look).toMatchObject({ name: "Darkness", entities: [] });
  const lit = await lighthouse();
  done(lit.ada, pickup);
  done(lit.bo, { kind: "move", exit: "north" });
  done(lit.ada, put);
  expect(ids(lit.bo.read())).not.toContain("beacon.hammer");
});

it("takes a held thing back as before, and the look then shows its holder without it", async () => {
  const { ada } = await lighthouse();
  done(ada, pickup);
  done(ada, put);
  const back = done(ada, pickup);
  expect(back.inventory.map(({ id }) => id)).toEqual(["beacon.hammer"]);
  expect(ids(back)).toContain("beacon.chest");
  expect(ids(back)).not.toContain("beacon.hammer");
});

it("still shows where things are after the act that wins", async () => {
  const { ada } = await lighthouse({ win: true });
  done(ada, pickup);
  const won = done(ada, put);
  expect(won.outcome).toBe("won");
  expect(entry(won, "beacon.hammer")?.container).toEqual({ id: "beacon.chest", name: "Chest" });
  expect(entry(ada.read(), "beacon.hammer")?.container).toEqual({
    id: "beacon.chest",
    name: "Chest",
  });
});
