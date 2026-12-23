import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  type PlainFactRecord,
  parseVisitorPolicy,
  validateWorldPack,
  WorldPackError,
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

// The lighthouse: the hall (Hammer, Axe, Chair, Chest, Desk, Glass) north to the gallery, up to
// the lantern room; the oil store east of the hall is staff only.
const ports = { sha256: sha256Hex };
const packPorts = createSimulatorPackPorts(ports);
const id = (value: string) => decodeOpaqueId(value, "ObjectId");
const hammer = id("beacon.hammer");
const axe = id("beacon.axe-01");
const chair = id("beacon.chair");
const chest = id("beacon.chest");

const blueDoor = {
  id: "beacon.blue-door",
  kind: "lock",
  on: { spaceId: "beacon.hall", exit: "north" },
  keyId: "beacon.hammer",
  withstands: 60,
};
// Barred from the lantern room: from the gallery only force gets past.
const hatch = {
  id: "beacon.hatch",
  kind: "bar",
  on: { spaceId: "beacon.tower", exit: "down" },
  withstands: 30,
};
const chestLock = {
  id: "beacon.chest-lock",
  kind: "lock",
  on: { entityId: "beacon.chest" },
  word: "mariner",
  withstands: 30,
};
const chairChain = {
  id: "beacon.chair-chain",
  kind: "chain",
  on: { entityId: "beacon.chair" },
  to: "beacon.desk",
  keyId: "beacon.hammer",
  withstands: 50,
};

const keeper = {
  id: "beacon.master",
  placeId: "beacon.hall",
  persona: "The lighthouse keeper.",
  speech: "Short and dry.",
  unavailable: "The keeper says nothing.",
};

function fact(subject: string, name: string, value: number | string): PlainFactRecord {
  return { subject, fact: name, status: "confirmed", value } as PlainFactRecord;
}

type Policy = ReturnType<typeof parseVisitorPolicy>;

async function lighthouse(
  fastenings: readonly object[],
  facts: readonly PlainFactRecord[] = [],
  edit: (policy: Policy) => Policy = (policy) => policy,
) {
  const source = await lighthouseSource((policy) => ({
    ...edit(policy),
    // The Axe pries.
    entities: edit(policy).entities.map((item) =>
      item.id === "beacon.axe-01" ? { ...item, toolUses: ["pry"] } : item,
    ),
    game: { visitors: { maximum: 2 }, characters: [keeper], fastenings },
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
      policy: { ...policy, spaceDefinitions: validated.value.spaces, facts: [...facts] },
    },
    issuer,
  );
  const ada = world.start(issuer, { name: "Ada" });
  const join = () => {
    const joined = world.join(issuer, ada, { name: "Bo" });
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  };
  return { world, ada, join };
}

/** Act and expect it taken. */
function done(session: { act(action: GameAction): GameAnswer }, action: GameAction) {
  const answer = session.act(action);
  expect(answer.refusal, JSON.stringify(action)).toBeUndefined();
  return answer;
}

function refusal(session: { act(action: GameAction): GameAnswer }, action: GameAction) {
  const answer = session.act(action);
  return answer.refusal;
}

it("declares a fastening's kind, what opens it and the force it stands, on exits and things", async () => {
  const { ada } = await lighthouse([blueDoor, hatch, chestLock, chairChain]);
  expect(ada.read().fastenings).toEqual([
    {
      target: "north",
      kind: "lock",
      condition: "fastened",
      words: "A lock holds the way north shut.",
    },
    {
      target: "beacon.chair",
      kind: "chain",
      condition: "fastened",
      words: "A chain holds the Chair to the Desk.",
    },
    {
      target: "beacon.chest",
      kind: "lock",
      condition: "fastened",
      words: "A lock holds the Chest shut.",
    },
  ]);
  // A chained thing stays; a locked chest takes nothing in.
  done(ada, { kind: "pickup", objectId: hammer });
  expect(refusal(ada, { kind: "pickup", objectId: chair })?.code).toBe("fastened");
  expect(refusal(ada, { kind: "put", objectId: hammer, containerId: chest })?.code).toBe(
    "fastened",
  );
  done(ada, { kind: "unfasten", target: "beacon.chair" });
  done(ada, { kind: "pickup", objectId: chair });

  // The pack refuses a fastening it cannot hold to.
  const invalid = async (fastening: object, path: string) => {
    const attempt = lighthouse([fastening]);
    await expect(attempt).rejects.toThrow();
    const error = await attempt.catch((caught: unknown) => caught);
    expect(String((error as Error).message)).toContain(path);
  };
  const { to: _to, ...loose } = chairChain;
  await invalid(loose, "fastenings[0].to");
  await invalid({ ...blueDoor, kind: "rope" }, "fastenings[0].kind");
  await invalid({ ...blueDoor, withstands: 0 }, "fastenings[0].withstands");
  await invalid({ ...blueDoor, on: { spaceId: "beacon.hall", exit: "west" } }, "fastenings[0].on");
  // One door, two sides: its return exit is the same door.
  const parse = (fastenings: object[]) => () =>
    parseVisitorPolicy({
      ...parseVisitorPolicyFixture,
      game: { fastenings },
    });
  const parseVisitorPolicyFixture = await policyOf();
  expect(parse([blueDoor])).not.toThrow();
  expect(
    parse([
      blueDoor,
      { ...hatch, id: "beacon.other", on: { spaceId: "beacon.gallery", exit: "south" } },
    ]),
  ).toThrow(WorldPackError);
});

async function policyOf() {
  let seen: unknown;
  await lighthouseSource((policy) => {
    seen = policy;
    return policy;
  });
  return seen as Record<string, unknown>;
}

it("opens quietly with the right key and word, fastens again, and a forced one stays broken", async () => {
  const { ada, join } = await lighthouse([blueDoor, chestLock]);
  const bo = join();
  // The key opens it, and fastens it again from either side.
  done(ada, { kind: "pickup", objectId: hammer });
  done(ada, { kind: "unfasten", target: "north" });
  done(ada, { kind: "move", exit: "north" });
  done(ada, { kind: "fasten", target: "south" });
  expect(refusal(bo, { kind: "move", exit: "north" })?.code).toBe("fastened");
  done(ada, { kind: "unfasten", target: "south" });
  // Quietly: Bo, in the hall, saw the key turn there but heard nothing from the gallery.
  expect(bo.perceptions().map(({ perception }) => perception)).toEqual([
    { kind: "act", person: expect.anything(), text: "Ada took the Hammer." },
    { kind: "act", person: expect.anything(), text: "Ada opened what fastened the way north." },
    { kind: "left", person: expect.anything() },
  ]);
  // The right word opens the chest; a wrong one does not.
  expect(refusal(bo, { kind: "unfasten", target: "beacon.chest", word: "sailor" })?.code).toBe(
    "fastened",
  );
  done(bo, { kind: "unfasten", target: "beacon.chest", word: "Mariner" });
  done(bo, { kind: "fasten", target: "beacon.chest", word: "mariner" });

  // Forced with the Axe, the chest's lock breaks and stays broken, for anyone who looks.
  done(bo, { kind: "pickup", objectId: axe });
  done(bo, { kind: "force", target: "beacon.chest", toolId: axe });
  const broken = {
    target: "beacon.chest",
    kind: "lock",
    condition: "broken",
    words: "The lock on the Chest is broken.",
  };
  expect(bo.read().fastenings).toContainEqual(broken);
  done(ada, { kind: "move", exit: "south" });
  expect(ada.read().fastenings).toContainEqual(broken);
  expect(refusal(bo, { kind: "fasten", target: "beacon.chest", word: "mariner" })).toEqual({
    code: "broken",
    reason: "The lock on the Chest is broken. It no longer fastens.",
  });
  done(bo, { kind: "put", objectId: axe, containerId: chest });
});

it("forcing is loud: seen where it happens, heard nearby by the way toward it, never far", async () => {
  const { ada, join } = await lighthouse([blueDoor, hatch]);
  done(ada, { kind: "pickup", objectId: hammer });
  done(ada, { kind: "unfasten", target: "north" });
  done(ada, { kind: "move", exit: "north" });
  const bo = join();
  const before = bo.perceptions().length;
  done(ada, { kind: "force", target: "up" });
  expect(bo.perceptions().slice(before)).toEqual([
    {
      position: expect.any(Number),
      cause: expect.any(Number),
      perception: { kind: "heard", text: "A crash comes from the way north." },
    },
  ]);
  const observer = (spaceId: string) => ({
    personaId: decodeOpaqueId("beacon.master", "WorldPersonaId"),
    spaceId: decodeOpaqueId(spaceId, "SpaceId"),
  });
  const forcing = (spaceId: string) => ada.feedFor!(observer(spaceId)).at(-1);
  expect(forcing("beacon.gallery")).toEqual({
    kind: "act",
    person: expect.objectContaining({ name: "Ada" }),
    text: "Ada forced the way up open.",
  });
  expect(forcing("beacon.tower")).toEqual({
    kind: "heard",
    text: "A crash comes from the way down.",
  });
  expect(forcing("beacon.store")).toEqual({
    kind: "heard",
    text: "A distant crash comes from the way west.",
  });
  // The keeper in the hall heard it, and it is the keeper's to answer from.
  const talk = bo.characterTalk({ characterId: "beacon.master" });
  expect(talk.ok && talk.request.memories).toContain("I heard a crash from the way north.");
  done(ada, { kind: "move", exit: "up" });
});

it("a thing set against a door holds it as far as its mass and the ground allow", async () => {
  const play = async (mass: number, grip?: string) => {
    const facts = [fact("beacon.chair", "mass", mass)];
    if (grip) facts.push(fact("beacon.hall", "grip", grip));
    const { ada, join } = await lighthouse([{ ...blueDoor, fastened: false }], facts);
    const bo = join();
    done(bo, { kind: "move", exit: "north" });
    done(ada, { kind: "pickup", objectId: chair });
    done(ada, { kind: "brace", objectId: chair, exit: "north" });
    expect(ada.read().fastenings).toContainEqual({
      target: "north",
      kind: "brace",
      condition: "braced",
      words: "The Chair is set against the way north.",
    });
    expect(refusal(ada, { kind: "move", exit: "north" })?.reason).toBe(
      "The way north will not give. The Chair is set against it; take it away first.",
    );
    return { ada, bo };
  };
  // 20 kg on firm ground holds 16 kgf: an ordinary push of 40 moves it.
  const light = await play(20_000);
  // Bo is also told that Ada changed something there since Bo last looked.
  expect(refusal(light.bo, { kind: "move", exit: "south" })?.reason).toContain(
    "The way south will not give. Something set against the far side holds it shut. It gives a little when you lean on it; force might break it.",
  );
  done(light.bo, { kind: "force", target: "south" });
  done(light.bo, { kind: "move", exit: "south" });
  // 80 kg on firm ground holds 64: it does not give.
  const heavy = await play(80_000);
  expect(refusal(heavy.bo, { kind: "force", target: "south" })?.reason).toContain(
    "The way south will not give. Something set against the far side holds it shut. It does not give at all when you lean on it.",
  );
  // The same 80 kg on slick ground holds 16.
  const slick = await play(80_000, "slick");
  done(slick.bo, { kind: "force", target: "south" });
  // Taken away, it holds nothing.
  done(heavy.ada, { kind: "pickup", objectId: chair });
  done(heavy.bo, { kind: "move", exit: "south" });
});

it("a refusal says what holds it in words and hints at a way past the visitor can sense", async () => {
  const { ada } = await lighthouse([blueDoor, hatch, chestLock]);
  expect(refusal(ada, { kind: "move", exit: "north" })).toEqual({
    code: "fastened",
    reason:
      "The way north will not give: a lock holds it. You see a keyhole. It does not give at all when you lean on it.",
  });
  done(ada, { kind: "pickup", objectId: hammer });
  expect(refusal(ada, { kind: "move", exit: "north" })?.reason).toBe(
    "The way north will not give: a lock holds it. Your Hammer might fit it. It does not give at all when you lean on it.",
  );
  expect(refusal(ada, { kind: "put", objectId: hammer, containerId: chest })?.reason).toBe(
    "The Chest will not give: a lock holds it. Letters are cut around it, as if it waits for a word. It gives a little when you lean on it; force might break it.",
  );
  done(ada, { kind: "unfasten", target: "north" });
  done(ada, { kind: "move", exit: "north" });
  expect(refusal(ada, { kind: "move", exit: "up" })?.reason).toBe(
    "The way up will not give: a bar holds it. It is fastened from the other side. It gives a little when you lean on it; force might break it.",
  );
  expect(refusal(ada, { kind: "unfasten", target: "up" })?.code).toBe("fastened");
});

it("a sealed fastening opens only to its key", async () => {
  const { word, ...lock } = chestLock;
  const sealed = { ...lock, keyId: "beacon.hammer", sealed: true };
  const { ada } = await lighthouse([sealed]);
  done(ada, { kind: "pickup", objectId: axe });
  expect(refusal(ada, { kind: "force", target: "beacon.chest", toolId: axe })).toEqual({
    code: "sealed",
    reason: "The Chest will not give to force: nothing but its own key opens it.",
  });
  expect(refusal(ada, { kind: "unfasten", target: "beacon.chest", word: "mariner" })?.code).toBe(
    "fastened",
  );
  done(ada, { kind: "pickup", objectId: hammer });
  done(ada, { kind: "unfasten", target: "beacon.chest" });
  done(ada, { kind: "put", objectId: axe, containerId: chest });
  // Only its key: a sealed fastening with a word is refused.
  await expect(lighthouse([{ ...sealed, word }])).rejects.toThrow("fastenings[0].word");
});

/** The pack with the hall `dark`, or the gallery. */
const darkened = (spaceId: string) => (policy: Policy) => ({
  ...policy,
  spaces: policy.spaces.map((space) => (space.id === spaceId ? { ...space, dark: true } : space)),
});
/** The pack with `archetype` a container standing `open` or shut. */
const container = (archetype: string, open: boolean) => (policy: Policy) => ({
  ...policy,
  mobility: {
    ...policy.mobility!,
    archetypes: [
      ...policy.mobility!.archetypes.filter(({ id }) => id !== archetype),
      { id: archetype, mobility: "world" as const, container: { open } },
    ],
  },
});
const memories = (session: { characterTalk: GameAnswerSession["characterTalk"] }) => {
  const talk = session.characterTalk({ characterId: "beacon.master" });
  return talk.ok ? talk.request.memories : [];
};
type GameAnswerSession = Awaited<ReturnType<typeof lighthouse>>["ada"];

it("declares a passage's fastening on the return its pack pairs with it, beside parallel ways", async () => {
  // The hall's hatch climbs to the gallery and its ladder comes back, beside north and south.
  const parallel = (policy: Policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) =>
      space.id === "beacon.hall"
        ? {
            ...space,
            exits: [...space.exits, { name: "hatch", to: "beacon.gallery", reverse: "ladder" }],
          }
        : space.id === "beacon.gallery"
          ? {
              ...space,
              exits: [...space.exits, { name: "ladder", to: "beacon.hall", reverse: "hatch" }],
            }
          : space,
    ),
  });
  const trapdoor = {
    id: "beacon.trapdoor",
    kind: "lock",
    on: { spaceId: "beacon.hall", exit: "hatch" },
    keyId: "beacon.hammer",
    withstands: 60,
    sealed: true,
  };
  const { ada } = await lighthouse([trapdoor], [], parallel);
  expect(refusal(ada, { kind: "move", exit: "hatch" })?.code).toBe("fastened");
  done(ada, { kind: "move", exit: "north" });
  expect(refusal(ada, { kind: "move", exit: "ladder" })?.code).toBe("fastened");
  done(ada, { kind: "move", exit: "south" });
});

it("declares a chain that holds a thing only where both lie, and holds it there", async () => {
  const { ada } = await lighthouse([chairChain]);
  done(ada, { kind: "pickup", objectId: hammer });
  done(ada, { kind: "unfasten", target: "beacon.chair" });
  done(ada, { kind: "pickup", objectId: chair });
  // Carried, the Chair is not beside the Desk: the chain does not hold it.
  expect(refusal(ada, { kind: "fasten", target: "beacon.chair" })?.code).toBe("apart");
  done(ada, { kind: "drop", objectId: chair });
  done(ada, { kind: "fasten", target: "beacon.chair" });
  expect(refusal(ada, { kind: "pickup", objectId: chair })?.code).toBe("fastened");
});

it("opens with its key or word quietly in the dark, and a shut container opens to its word", async () => {
  // In the dark hall the keeper hears nothing of a word that opens the chest.
  const dark = await lighthouse([chestLock], [], darkened("beacon.hall"));
  done(dark.ada, { kind: "unfasten", target: "beacon.chest", word: "mariner" });
  expect(memories(dark.ada).join(" ")).not.toContain("fastened");
  // A chest that stands shut opens with its word, and takes things in.
  const shut = await lighthouse([chestLock], [], container("beacon.chest-kind", false));
  done(shut.ada, { kind: "pickup", objectId: hammer });
  expect(refusal(shut.ada, { kind: "put", objectId: hammer, containerId: chest })?.code).toBe(
    "fastened",
  );
  done(shut.ada, { kind: "unfasten", target: "beacon.chest", word: "mariner" });
  done(shut.ada, { kind: "put", objectId: hammer, containerId: chest });
  done(shut.ada, { kind: "pickup", objectId: hammer });
});

it("forcing is loud only where the visitor stands: a thing out of reach is not forced", async () => {
  const { ada } = await lighthouse([chestLock]);
  done(ada, { kind: "pickup", objectId: axe });
  done(ada, { kind: "move", exit: "north" });
  expect(refusal(ada, { kind: "force", target: "beacon.chest", toolId: axe })?.code).toBe(
    "unavailable",
  );
  expect(memories(ada).join(" ")).not.toContain("crash");
});

it("things set against a door hold together as their masses sum, not as each rounds", async () => {
  const facts = [fact("beacon.chair", "mass", 24_900), fact("beacon.hammer", "mass", 25_100)];
  const { ada, join } = await lighthouse([{ ...blueDoor, fastened: false }], facts);
  const bo = join();
  done(bo, { kind: "move", exit: "north" });
  done(ada, { kind: "pickup", objectId: chair });
  done(ada, { kind: "pickup", objectId: hammer });
  done(ada, { kind: "brace", objectId: chair, exit: "north" });
  done(ada, { kind: "brace", objectId: hammer, exit: "north" });
  // 50 kg on firm ground holds 40 kgf: an ordinary push of 40 does not exceed it.
  expect(refusal(bo, { kind: "force", target: "south" })?.code).toBe("fastened");
});

it("a refusal hints only by the senses the body has, and never at a way too dark to find", async () => {
  const hearing = [{ ...fact("visitor", "senses", ""), value: ["hearing"] } as PlainFactRecord];
  const deaf = await lighthouse([blueDoor], hearing);
  expect(refusal(deaf.ada, { kind: "move", exit: "north" })?.reason).toBe(
    "The way north will not give: a lock holds it.",
  );
  // In the dark gallery the way up is not found, so nothing of its bar is told or forced.
  const { ada } = await lighthouse([hatch], [], darkened("beacon.gallery"));
  done(ada, { kind: "move", exit: "north" });
  // A hidden way and a made-up one get the same refusal, whichever act names them.
  done(ada, { kind: "move", exit: "south" });
  done(ada, { kind: "pickup", objectId: hammer });
  done(ada, { kind: "move", exit: "north" });
  for (const exit of ["up", "nowhere"]) {
    for (const action of [
      { kind: "move", exit },
      { kind: "force", target: exit },
      { kind: "unfasten", target: exit },
      { kind: "fasten", target: exit },
      { kind: "brace", objectId: hammer, exit },
    ] as GameAction[])
      expect(refusal(ada, action), JSON.stringify(action)).toEqual({
        code: "too-dark",
        reason: "It is too dark to find that way.",
      });
  }
});

it("keeps a tied thing out of anything carried, whether fastened in it or put into it", async () => {
  const hammerChain = {
    ...chairChain,
    id: "beacon.hammer-chain",
    on: { entityId: "beacon.hammer" },
  };
  const { keyId: _key, ...worded } = { ...hammerChain, word: "anchor" };
  const glass = id("beacon.glass");
  const open = container("beacon.glass-kind", true);
  const loose = await lighthouse([{ ...worded, fastened: false }], [], open);
  done(loose.ada, { kind: "pickup", objectId: hammer });
  done(loose.ada, { kind: "pickup", objectId: glass });
  done(loose.ada, { kind: "put", objectId: hammer, containerId: glass });
  // In a carried glass the Hammer does not lie beside the Desk.
  expect(
    refusal(loose.ada, { kind: "fasten", target: "beacon.hammer", word: "anchor" })?.code,
  ).toBe("apart");
  done(loose.ada, { kind: "drop", objectId: glass });
  done(loose.ada, { kind: "fasten", target: "beacon.hammer", word: "anchor" });
  expect(refusal(loose.ada, { kind: "pickup", objectId: glass })?.code).toBe("fastened");
  expect(refusal(loose.ada, { kind: "pickup", objectId: hammer })?.code).toBe("fastened");
  // A chained Hammer is not put into a carried glass either.
  const chained = await lighthouse([worded], [], open);
  done(chained.ada, { kind: "pickup", objectId: glass });
  expect(refusal(chained.ada, { kind: "put", objectId: hammer, containerId: glass })?.code).toBe(
    "fastened",
  );
});

it("tells what holds a thing only of one in reach: never of one left in another room", async () => {
  const glass = id("beacon.glass");
  const { ada, join } = await lighthouse([chairChain], [], (policy) =>
    container("beacon.glass-kind", true)(darkened("beacon.gallery")(policy)),
  );
  const bo = join();
  const boId = ada.read().people.find(({ name }) => name === "Bo")!.id;
  done(ada, { kind: "pickup", objectId: glass });
  done(ada, { kind: "move", exit: "north" });
  done(bo, { kind: "move", exit: "north" });
  // The Chair, chained to the Desk back in the hall, is out of reach: nothing of its chain is told.
  for (const action of [
    { kind: "put", objectId: chair, containerId: glass },
    { kind: "pickup", objectId: chair },
    { kind: "give", objectId: chair, characterId: boId },
  ] as GameAction[]) {
    const refused = refusal(ada, action);
    expect(refused?.code, JSON.stringify(action)).not.toBe("fastened");
    expect(refused?.reason, JSON.stringify(action)).not.toMatch(/chain|keyhole|lock/i);
  }
});

it("a sealed container keeps what is in a container inside it, and an inherited id seals too", async () => {
  const { word: _word, ...lock } = chestLock;
  const sealed = { ...lock, keyId: "beacon.axe-01", sealed: true };
  const glass = id("beacon.glass");
  const { ada, join } = await lighthouse([sealed], [], container("beacon.glass-kind", true));
  const bo = join();
  done(ada, { kind: "pickup", objectId: axe });
  done(ada, { kind: "unfasten", target: "beacon.chest" });
  done(ada, { kind: "pickup", objectId: hammer });
  done(ada, { kind: "put", objectId: hammer, containerId: glass });
  done(ada, { kind: "pickup", objectId: glass });
  done(ada, { kind: "put", objectId: glass, containerId: chest });
  done(ada, { kind: "fasten", target: "beacon.chest" });
  expect(refusal(bo, { kind: "pickup", objectId: hammer })?.code).toBe("fastened");
  expect(refusal(bo, { kind: "pickup", objectId: glass })?.code).toBe("fastened");

  // A fastening named `constructor` reads only its own condition, after another one opens.
  const own = await lighthouse([
    { ...blueDoor, fastened: false },
    { ...sealed, id: "constructor" },
  ]);
  done(own.ada, { kind: "pickup", objectId: hammer });
  done(own.ada, { kind: "fasten", target: "north" });
  expect(refusal(own.ada, { kind: "put", objectId: hammer, containerId: chest })?.code).toBe(
    "fastened",
  );
});
