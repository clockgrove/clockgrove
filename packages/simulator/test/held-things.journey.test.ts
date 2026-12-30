// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: A thing put in an open container shows in each player's look with what holds it,
//  after a win too; a shut container, the dark or another place hides it, and taking it back
//  leaves its holder alone in the look; bringing a photo, and moving while another holds a light,
//  take the same steps and read no description of a thing elsewhere, whatever the pack describes
import { decodeOpaqueId } from "@clockgrove/contracts";
import { countListingSteps } from "@clockgrove/kernel";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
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
const BRINGING = {
  level: "full",
  search: "room",
  photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 9 },
  filters: { violence: false, hate: false, badLanguage: null },
} as const;
let order: string[] = [];
/** How many descriptions the game's own list of its pack has given out. */
let described = 0;
/** `structuredClone`, by which a game takes its own copy of its pack, whose list then counts. */
function countingClone<T>(value: T): T {
  const copy = clone(value) as T & Partial<Policy>;
  if (!copy?.entities || !copy.spaces) return copy;
  const entities = new Proxy(copy.entities, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) described += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  return { ...copy, entities };
}
const clone = structuredClone;
type Policy = ReturnType<typeof parseVisitorPolicy>;

/** `lit`: things made light sources; `tools`: the Hammer and the Axe read in the light as one group. */
async function lighthouse({
  shut = false,
  locked = false,
  dark = false,
  win = false,
  lit = [] as string[],
  tools = false,
  elsewhere = 0,
} = {}) {
  const source = await lighthouseSource((policy: Policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) =>
      dark && space.id === "beacon.hall" ? { ...space, dark: true } : space,
    ),
    entities: policy.entities.map((item) => ({
      ...item,
      ...(lit.includes(item.id) && { light: { flame: true, heat: true } as const }),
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
      ...((shut || locked) && { fastenings: [chestLock] }),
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
  described = 0;
  if (elsewhere) vi.stubGlobal("structuredClone", countingClone);
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: {
        ...policy,
        ...(elsewhere && {
          bringing: BRINGING,
          entities: [
            ...policy.entities,
            ...Array.from({ length: elsewhere }, (_, index) => {
              const id = `far-${index}`;
              return { id, name: id, description: id };
            }),
          ],
        }),
        spaceDefinitions: validated.value.spaces,
      },
    },
    issuer,
  );
  vi.unstubAllGlobals();
  // Every description is read once as the world is made: the count is on the list the game keeps.
  if (elsewhere) expect(described).toBeGreaterThan(elsewhere);
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  return { ada, bo: joined.session };
}

/** The listing steps `run` takes, and the descriptions it reads from the game's list. */
function measured<T>(run: () => T) {
  const before = described;
  const { result, steps } = countListingSteps(run);
  return { result, steps: { ...steps, described: described - before } };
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
const inChest = { id: "beacon.chest", name: "Chest" };
const unlock = { kind: "unfasten", target: "beacon.chest", word: "mariner" } as const;
/** Takes the Hammer and puts it in the Chest, by its own id or `as` a handle. */
function stow(session: { act(action: GameAction): GameAnswer }, as = hammer) {
  done(session, { ...pickup, objectId: as });
  return done(session, { ...put, objectId: as });
}
/** In the dark a grouped thing answers to its own handle, its place in the pack's list. */
const handleOf = (id: string) => decodeOpaqueId(`visitor-object-${order.indexOf(id)}`, "ObjectId");
const named = (answer: GameAnswer) =>
  answer.look.ok ? answer.look.entities.map((e) => [e.name, e.container?.name]) : [];

it("shows a thing put in an open container in the look, naming its holder, to each player there", async () => {
  const { ada, bo } = await lighthouse();
  const answer = stow(ada);
  expect(answer.inventory).toEqual([]);
  expect(entry(answer, "beacon.hammer")).toMatchObject({ name: "Hammer", container: inChest });
  expect(entry(bo.read(), "beacon.hammer")?.container).toEqual(inChest);
  // The holder itself stays a loose thing of the place.
  expect(entry(answer, "beacon.chest")?.container).toBeUndefined();
});

it("keeps a thing in a shut container out of the look", async () => {
  // A Chest that began shut, and one that began open and a player locks.
  for (const began of [{ shut: true }, { locked: true }]) {
    const { ada, bo } = await lighthouse(began);
    done(ada, unlock);
    stow(ada);
    const locked = done(ada, { ...unlock, kind: "fasten" });
    expect(ids(locked)).toContain("beacon.chest");
    expect(ids(locked)).not.toContain("beacon.hammer");
    expect(ids(bo.read())).not.toContain("beacon.hammer");
  }
});

it("shows nothing held in the dark, nor to a player out of sight", async () => {
  const dark = await lighthouse({ dark: true });
  expect(stow(dark.ada).look).toMatchObject({ name: "Darkness", entities: [] });
  const lit = await lighthouse();
  done(lit.bo, { kind: "move", exit: "north" });
  stow(lit.ada);
  expect(ids(lit.bo.read())).not.toContain("beacon.hammer");
});

it("takes a held thing back as before, and the look then shows its holder without it", async () => {
  const { ada } = await lighthouse();
  stow(ada);
  const back = done(ada, pickup);
  expect(back.inventory.map(({ id }) => id)).toEqual(["beacon.hammer"]);
  expect(ids(back)).toContain("beacon.chest");
  expect(ids(back)).not.toContain("beacon.hammer");
});

it("still shows where things are after the act that wins", async () => {
  // The Chest open from the start, then one that began shut.
  for (const shut of [false, true]) {
    const { ada } = await lighthouse({ shut, win: true });
    if (shut) done(ada, unlock);
    const won = stow(ada);
    expect(won.outcome).toBe("won");
    for (const answer of [won, ada.read()])
      expect(entry(answer, "beacon.hammer")?.container).toEqual(inChest);
  }
});

it("shows a grouped thing's holder under its group's name while another of the group lies loose", async () => {
  const { ada, bo } = await lighthouse({ dark: true, lit: ["beacon.glass"], tools: true });
  stow(ada, handleOf("beacon.hammer"));
  const lit = done(ada, { kind: "light", target: "beacon.glass" });
  for (const answer of [lit, bo.read()]) {
    expect(named(answer).filter(([name]) => name === "tools")).toEqual([
      ["tools", undefined],
      ["tools", "Chest"],
    ]);
    expect(JSON.stringify(answer.look)).not.toMatch(/Hammer|beacon\.hammer|visitor-object/u);
  }
});

it("names no grouped light in the dark, nor a holder the dark hides", async () => {
  const grouped = await lighthouse({ dark: true, lit: ["beacon.hammer"], tools: true });
  expect(named(stow(grouped.ada, handleOf("beacon.hammer")))).toEqual([]);
  expect(named(grouped.bo.read())).toEqual([]);
  const plain = await lighthouse({ dark: true, lit: ["beacon.hammer"] });
  expect(named(stow(plain.ada))).toEqual([["Hammer", undefined]]);
  expect(named(plain.bo.read())).toEqual([["Hammer", undefined]]);
});

it("brings photos in the same steps, however many things the pack describes elsewhere", async () => {
  const counted: unknown[] = [];
  for (const elsewhere of [128, 1_280, 12_800, 50_000]) {
    const { ada } = await lighthouse({ elsewhere });
    const bring = (item: string) =>
      measured(() =>
        done(ada, { kind: "bring", item, media: { kind: "photo", wordsSha256: "0".repeat(64) } }),
      );
    const brought = [bring("photo-1"), bring("photo-2")];
    expect(brought.map(({ result }) => result.inventory.map(({ name }) => name))).toEqual([
      ["Print"],
      ["Print", "Print"],
    ]);
    counted.push(brought.map(({ steps }) => steps));
    for (const { steps } of brought) expect(steps.described).toBe(0);
  }
  for (const steps of counted) expect(steps).toEqual(counted[0]);
});

it("moves in the same steps while another holds a light, however many things the pack describes elsewhere", async () => {
  const counted: unknown[] = [];
  for (const elsewhere of [128, 1_280, 12_800, 50_000]) {
    const { ada, bo } = await lighthouse({ elsewhere, lit: ["beacon.hammer"] });
    done(bo, pickup);
    const { result, steps } = measured(() => done(ada, { kind: "move", exit: "north" }));
    expect(result.look).toMatchObject({ ok: true, spaceId: "beacon.gallery" });
    expect(steps.described).toBe(0);
    counted.push(steps);
  }
  for (const steps of counted) expect(steps).toEqual(counted[0]);
});
