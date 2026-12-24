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
let order: string[] = [];
type Policy = ReturnType<typeof parseVisitorPolicy>;

/** `lit`: things made light sources; `tools`: the Hammer and the Axe read in the light as one group. */
async function lighthouse({
  shut = false,
  locked = shut,
  dark = false,
  win = false,
  lit = [] as string[],
  tools = false,
} = {}) {
  const source = await lighthouseSource((policy: Policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) =>
      dark && space.id === "beacon.hall" ? { ...space, dark: true } : space,
    ),
    entities: policy.entities.map((item) => ({
      ...item,
      ...(lit.includes(item.id) && { light: true as const }),
      ...(tools && ["beacon.hammer", "beacon.axe-01"].includes(item.id) && { group: "tools" }),
    })),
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
      ...(locked && { fastenings: [chestLock] }),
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
  order = policy.entities.map(({ id }) => id);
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

/** In the dark a grouped thing answers to its own handle, its place in the pack's list. */
const handleOf = (id: string) => decodeOpaqueId(`visitor-object-${order.indexOf(id)}`, "ObjectId");
const named = (answer: GameAnswer) =>
  answer.look.ok
    ? answer.look.entities.map(({ name, container }) => [name, container?.name] as const)
    : [];

it("shows a grouped thing's holder under its group's name while another of the group lies loose", async () => {
  const { ada, bo } = await lighthouse({ dark: true, lit: ["beacon.glass"], tools: true });
  done(ada, { kind: "pickup", objectId: handleOf("beacon.hammer") });
  done(ada, { kind: "put", objectId: handleOf("beacon.hammer"), containerId: chest });
  const lit = done(ada, { kind: "light", target: "beacon.glass" });
  for (const answer of [lit, bo.read()]) {
    expect(named(answer).filter(([name]) => name === "tools")).toEqual([
      ["tools", undefined],
      ["tools", "Chest"],
    ]);
    expect(JSON.stringify(answer.look)).not.toMatch(/Hammer|beacon\.hammer|visitor-object/u);
  }
});

it("hides what a chest that began open holds once a player locks it", async () => {
  const { ada, bo } = await lighthouse({ locked: true });
  done(ada, { kind: "unfasten", target: "beacon.chest", word: "mariner" });
  done(ada, pickup);
  expect(entry(done(ada, put), "beacon.hammer")?.container?.name).toBe("Chest");
  const locked = done(ada, { kind: "fasten", target: "beacon.chest", word: "mariner" });
  expect(ids(locked)).not.toContain("beacon.hammer");
  expect(ids(bo.read())).not.toContain("beacon.hammer");
});

it("names no grouped light in the dark, nor a holder the dark hides", async () => {
  const grouped = await lighthouse({ dark: true, lit: ["beacon.hammer"], tools: true });
  done(grouped.ada, { kind: "pickup", objectId: handleOf("beacon.hammer") });
  const stowed = done(grouped.ada, {
    kind: "put",
    objectId: handleOf("beacon.hammer"),
    containerId: chest,
  });
  expect(named(stowed)).toEqual([]);
  expect(named(grouped.bo.read())).toEqual([]);
  const plain = await lighthouse({ dark: true, lit: ["beacon.hammer"] });
  done(plain.ada, pickup);
  expect(named(done(plain.ada, put))).toEqual([["Hammer", undefined]]);
  expect(named(plain.bo.read())).toEqual([["Hammer", undefined]]);
});

it("shows where the winning thing is in a chest that began shut", async () => {
  const { ada } = await lighthouse({ shut: true, win: true });
  done(ada, { kind: "unfasten", target: "beacon.chest", word: "mariner" });
  done(ada, pickup);
  const won = done(ada, put);
  expect(won.outcome).toBe("won");
  for (const answer of [won, ada.read()])
    expect(entry(answer, "beacon.hammer")?.container).toEqual({
      id: "beacon.chest",
      name: "Chest",
    });
});
