// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: In Bellwater, free text ruled to the gate's and the wax latch's acts does what the
//  guards allow, a refused act, no act or an unlisted act spends no turn, and the journal keeps
//  the named acts for replay without a model.
import { join } from "node:path";
import { decodeRefereeRuling } from "@clockgrove/client";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  type PlainFactRecord,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createSimulatorPackPorts,
  type GameAction,
  type RefereeRuling,
  seedGenesis,
} from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

async function bellwater() {
  const { source } = await loadPack(
    join(REPO_ROOT, "packages/simulator/test/fixtures/cave-engine"),
  );
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: "bellwater", guestId: `guest-${++serial}` }) };
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      policy: { ...policy, spaceDefinitions: validated.value.spaces },
    },
    issuer,
  );
  return { world, issuer };
}

const id = (value: string) => decodeOpaqueId(value, "ObjectId");
const unlock = "unlock the gate with the key";
const melt = "melt the wax latch with the lit lantern";
const stairs: GameAction = { kind: "move", exit: "stairs" };
const opens: GameAction = {
  kind: "use",
  toolId: id("bellwater.lantern"),
  targetId: id("bellwater.latch"),
  use: "open",
};

it("plays Bellwater's gate and wax latch from free text as the guards allow, and replays without a model", async () => {
  const { world, issuer } = await bellwater();
  const game = world.start(issuer);
  // Rules, not the referee, decide: each ruling is played as the named act it chooses.
  const ruled = (action: string, ruling: RefereeRuling) => {
    const turn = game.read().turn;
    const answer = game.act({ kind: "referee", action, ruling });
    return { answer, spent: game.read().turn - turn };
  };
  const named = (...actions: GameAction[]) => {
    for (const action of actions) expect(game.act(action).refusal).toBeUndefined();
  };
  named({ kind: "pickup", objectId: id("bellwater.lantern") }, { kind: "move", exit: "mouth" });

  // The list holds every act the player could name here, the gate's too, and each sense's look.
  const menu = game.referee({ action: unlock });
  if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
  const acts = menu.request.offers.flatMap((offer) => (offer.kind === "act" ? [offer.act] : []));
  expect(acts).toEqual(
    expect.arrayContaining([
      stairs,
      { kind: "move", exit: "hut" },
      { kind: "light", target: id("bellwater.lantern") },
      { kind: "listen" },
      { kind: "touch" },
    ]),
  );
  expect(menu.request.offers.filter((offer) => offer.kind === "examine")).toEqual(
    [undefined, "bellwater.lantern"].flatMap((objectId) =>
      ["look", "touch", "smell", "listen"].map((sense) => ({
        kind: "examine",
        sense,
        ...(objectId && { objectId }),
      })),
    ),
  );

  // The locked way is told by the lock the player sees and that it asks for its key, not by where
  // the key lies, which only the guard's refusal tells.
  expect(menu.request.scene.exits).toEqual([
    { name: "hut", description: "The way hut." },
    { name: "seep", description: "The way seep." },
    {
      name: "stairs",
      description:
        "A lock holds the way stairs shut. It asks for its key: going through with the key unlocks it.",
    },
  ]);

  // Without the key the guard's own words answer, and no turn is spent.
  const locked = ruled(unlock, { kind: "act", act: stairs });
  expect(locked.answer.refusal?.reason).toBe(
    "The stair gate is locked. Bring the key from the hut.",
  );
  expect(locked.answer.ruling).toEqual({
    changed: false,
    reason: "The stair gate is locked. Bring the key from the hut.",
    act: stairs,
  });
  expect(locked.spent).toBe(0);
  // No act, or one the list never offered, gets a plain answer and spends no turn either.
  for (const ruling of [
    { kind: "none" },
    { kind: "act", act: { kind: "move", exit: "vault" } },
  ] as const) {
    const { answer, spent } = ruled("sing the gate open", ruling);
    expect([answer.refusal, spent]).toEqual([
      ruling.kind === "none"
        ? {
            code: "no-effect",
            reason: "Nothing you can do here matches that. Try one of the actions look lists.",
          }
        : { code: "referee-unavailable", reason: "The referee could not decide this action." },
      0,
    ]);
  }
  const smelt = ruled("sniff the air", { kind: "examine", sense: "smell" });
  expect([smelt.answer.ruling, smelt.spent]).toEqual([
    { changed: false, reason: "You smell nothing.", examined: { sense: "smell" } },
    0,
  ]);

  named({ kind: "move", exit: "hut" }, { kind: "pickup", objectId: id("bellwater.key") });
  named({ kind: "move", exit: "mouth" });
  const opened = ruled(unlock, { kind: "act", act: stairs });
  expect([opened.answer.refusal, opened.answer.ruling, opened.spent]).toEqual([
    undefined,
    { changed: true, reason: "Played as the act it names.", act: stairs },
    1,
  ]);
  expect(game.read().look).toMatchObject({ spaceId: "bellwater.stairs" });

  named(
    ...["ledge", "gallery", "span"].map((exit): GameAction => ({ kind: "move", exit })),
    { kind: "light", target: id("bellwater.lantern") },
    ...["kiln", "well"].map((exit): GameAction => ({ kind: "move", exit })),
  );
  const vault = () => {
    const seen = game.referee({ action: melt });
    return seen.ok && seen.request.scene.exits.find(({ name }) => name === "vault")?.description;
  };
  expect(vault()).toBe("The wax latch holds the way vault shut.");
  const melted = ruled(melt, { kind: "act", act: opens });
  expect(vault()).toBe("The way vault.");
  expect([melted.answer.refusal, melted.spent]).toEqual([undefined, 1]);
  named({ kind: "move", exit: "vault" });

  // The journal keeps the named acts: replay, resume and copies never ask a model.
  const { journal } = game.snapshot();
  expect(JSON.stringify(journal)).not.toMatch(/unlock|melt|referee/u);
  expect(world.replay(journal)).toEqual(game.snapshot());
  expect(world.resume(issuer, journal).read()).toEqual(game.read());
});

it("lets a visitor of a shared cave call back what another holds, in their own words", async () => {
  const { world, issuer } = await bellwater();
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const key = id("bellwater.key");
  expect(ada.act({ kind: "pickup", objectId: key }).refusal).toBeUndefined();
  expect(ada.act({ kind: "move", exit: "mouth" }).refusal).toBeUndefined();
  const menu = bo.referee({ action: "call the key back" });
  if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
  const recall: GameAction = { kind: "recall", objectId: key };
  expect(menu.request.offers).toContainEqual({ kind: "act", act: recall });
  expect(menu.request.scene.others).toEqual([{ id: "bellwater.key", name: "key" }]);
  const ruling: RefereeRuling = { kind: "act", act: recall };
  expect(bo.act({ kind: "referee", action: "call the key back", ruling }).refusal).toBeUndefined();
  expect(ada.read().inventory).toEqual([]);

  // Beside each other and the hermit, each visitor can be examined; a cave's talk stays its people's.
  const people = ada.read().people;
  const boId = people.find(({ name }) => name === "Bo")!.id;
  const beside = ada.referee({ action: "look Bo over" });
  if (!beside.ok) throw new Error(JSON.stringify(beside.refusal));
  expect(beside.request.scene.people).toEqual(people.map(({ id, name }) => ({ id, name })));
  const look: RefereeRuling = { kind: "examine", sense: "look", objectId: boId };
  expect(beside.request.offers).toContainEqual(look);
  expect(JSON.stringify(beside.request.offers.filter(({ kind }) => kind === "act"))).not.toContain(
    boId,
  );
  const looked = ada.act({ kind: "referee", action: "look Bo over", ruling: look });
  expect(looked.ruling?.examined).toEqual({ sense: "look", objectId: boId });

  // One who left is told so, and learns nothing of what the cave did since.
  bo.leave();
  expect(ada.act({ kind: "pickup", objectId: key }).refusal).toBeUndefined();
  const left = bo.act({ kind: "move", exit: "mouth" }).refusal;
  expect(left?.code).toBe("left");
  expect(bo.referee({ action: "where is the key?" })).toEqual({ ok: false, refusal: left });
  const after = bo.act({
    kind: "referee",
    action: "look around",
    ruling: { kind: "examine", sense: "look" },
  });
  expect([after.refusal, after.ruling]).toEqual([left, undefined]);
});

type Policy = ReturnType<typeof parseVisitorPolicy>;

async function sharedLighthouse(
  game: object = {},
  facts: readonly object[] = [],
  edit: (policy: Policy) => Policy = (policy) => policy,
) {
  const source = await lighthouseSource((seed) => {
    const policy = edit(seed);
    return {
      ...policy,
      // A desk whose strike needs confirmation; the glass breaks under the hammer.
      entities: policy.entities.map((entity) =>
        entity.id === "beacon.desk" ? { ...entity, irreversibleUses: ["strike" as const] } : entity,
      ),
      game: {
        visitors: { maximum: 2 },
        points: [{ id: "lens", when: { kind: "moved", spaceId: "beacon.tower" } }],
        win: { points: ["lens"] },
        characters: [
          {
            id: "beacon.pilot",
            placeId: "beacon.gallery",
            persona: "The harbour pilot, who watches the gallery.",
            speech: "Short and gruff.",
            unavailable: "The Pilot only grunts.",
          },
        ],
        ...game,
      },
    };
  });
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
  const built = await buildWorldPack(source, packPorts);
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const validated = await validateWorldPack(source, packPorts);
  if (!validated.ok) throw new Error(JSON.stringify(validated.error));
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  let serial = 0;
  const issuer = { issue: () => ({ gameId: `game-${++serial}`, guestId: `guest-${serial}` }) };
  const world = createPrivateGameWorld(
    {
      state: seeded.value.bundle.state,
      randomState: seeded.value.bundle.randomState,
      policy: {
        ...policy,
        spaceDefinitions: validated.value.spaces,
        ...(facts.length && { facts: facts as PlainFactRecord[] }),
      },
    },
    issuer,
  );
  return { world, issuer };
}

it("offers a shared game's gifts, recalls, other visitors and talks, records each examination, and no use needing confirmation", async () => {
  const { world, issuer } = await sharedLighthouse();
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const hammer = id("beacon.hammer");
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  const boId = ada.read().people.find(({ name }) => name === "Bo")!.id;
  const offered = (action: string) => {
    const menu = ada.referee({ action });
    if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
    return menu.request;
  };
  const ruled = (action: string, ruling: RefereeRuling) => {
    const turn = ada.read().turn;
    const answer = ada.act({ kind: "referee", action, ruling });
    return { answer, spent: ada.read().turn - turn };
  };

  // A gift goes to the visitor beside Ada, and Bo can be looked at; no use is offered whose
  // strike needs confirmation (the desk) or would break its target (the glass).
  const give: GameAction = { kind: "give", objectId: hammer, characterId: boId };
  const menu = offered("hand Bo the hammer");
  const acts = menu.offers.flatMap((offer) => (offer.kind === "act" ? [offer.act] : []));
  expect(acts).toContainEqual(give);
  expect(acts.filter(({ kind }) => kind === "use")).toEqual([]);
  expect(menu.offers).toContainEqual({ kind: "examine", sense: "look", objectId: boId });
  expect(menu.scene.people).toContainEqual({ id: boId, name: "Bo" });
  expect(ruled("hand Bo the hammer", { kind: "act", act: give }).spent).toBe(1);
  // A gift is taken only on the other's yes.
  const adaId = bo.read().people.find(({ name }) => name === "Ada")!.id;
  bo.act({ kind: "accept", personId: adaId, help: "give", objectId: hammer });
  expect(bo.read().inventory.map(({ name }) => name)).toEqual(["Hammer"]);

  // At the entry, what Bo holds can be called back by its name.
  const recall: GameAction = { kind: "recall", objectId: id("Hammer") };
  expect(offered("call my hammer back").offers).toContainEqual({ kind: "act", act: recall });
  expect(ruled("call my hammer back", { kind: "act", act: recall }).spent).toBe(1);
  expect(bo.read().inventory).toEqual([]);
  const here = ada.read().look;
  expect(here.ok && here.entities.map(({ name }) => name)).toContain("Hammer");

  // An examination records its sense and subject, and takes no turn.
  const looked = ruled("look Bo over", { kind: "examine", sense: "look", objectId: boId });
  expect([looked.answer.ruling?.examined, looked.spent]).toEqual([
    { sense: "look", objectId: boId },
    0,
  ]);

  // A chosen talk carries the character's answer, as the named talk does, and keeps its reply.
  expect(ada.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  const talk: GameAction = { kind: "talk", characterId: "beacon.pilot" };
  expect(offered("ask the pilot about the weather").offers).toContainEqual({
    kind: "act",
    act: talk,
  });
  const talked = ada.act({
    kind: "referee",
    action: "ask the pilot about the weather",
    ruling: { kind: "act", act: talk },
    answer: { text: "Fog by dawn." },
  });
  expect(talked.speech?.map(({ text }) => text)).toEqual(["Fog by dawn."]);
  expect(talked.ruling?.act).toEqual(talk);
});

it("offers a game's fastenings, blows, claims, help, know-how, holdings and rest by the handles each takes", async () => {
  const fact = (subject: string, name: string, value: number | string) => ({
    subject,
    fact: name,
    status: "confirmed",
    value,
  });
  const { world, issuer } = await sharedLighthouse(
    {
      fastenings: [
        {
          id: "beacon.blue-door",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: "beacon.hammer",
          withstands: 60,
        },
      ],
      tiredness: { limit: 6 },
      knowHow: [
        {
          id: "knots",
          name: "tying a sheet bend",
          opens: [{ use: "open", targetId: "beacon.desk" }],
          readIn: ["beacon.chair"],
        },
      ],
      characters: [
        {
          id: "beacon.pilot",
          placeId: "beacon.gallery",
          persona: "The harbour pilot.",
          speech: "Short.",
          unavailable: "The Pilot nods.",
          knows: [{ knowHow: "knots", cause: "worked-out" }],
        },
      ],
      holdings: {
        stream: "weather",
        outside: "count",
        pieces: [
          { id: "beacon.sun", name: "Sun card" },
          { id: "beacon.moon", name: "Moon card" },
        ],
        deal: 1,
      },
    },
    [
      fact("beacon.hammer", "mass", 1000),
      fact("beacon.hammer", "material", "iron"),
      fact("beacon.chair", "mass", 4000),
      fact("beacon.chair", "material", "wood"),
    ],
  );
  const ada = world.start(issuer, { name: "Ada" });
  const [hammer, chair] = [id("beacon.hammer"), id("beacon.chair")];
  // A thing can be claimed before anyone else is there.
  const alone = ada.referee({ action: "this chair is mine" });
  expect(alone.ok && alone.request.offers).toContainEqual({
    kind: "act",
    act: { kind: "claim", objectId: chair },
  });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  expect(ada.act({ kind: "pickup", objectId: hammer }).refusal).toBeUndefined();
  const person = (game: typeof ada, name: string) =>
    game.read().people.find((each) => each.name === name)!.id;
  const [boId, adaId] = [person(ada, "Bo"), person(bo, "Ada")];
  const menuOf = (game: typeof ada) => {
    const menu = game.referee({ action: "unlock the blue door with the hammer" });
    if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
    return menu.request;
  };
  const actsOf = (game: typeof ada) =>
    menuOf(game).offers.flatMap((offer) => (offer.kind === "act" ? [offer.act] : []));
  const piece = ada.read().holding!.pieces[0]!;
  expect(actsOf(ada)).toEqual(
    expect.arrayContaining([
      { kind: "unfasten", target: "north" },
      { kind: "force", target: "north" },
      { kind: "brace", objectId: hammer, exit: "north" },
      { kind: "hit", toolId: hammer, targetId: chair },
      { kind: "claim", objectId: chair },
      { kind: "lift", objectId: chair, personId: boId },
      { kind: "hold", objectId: hammer, personId: boId },
      { kind: "leg-up", exit: "north", personId: boId },
      { kind: "steady", exit: "north", personId: boId },
      { kind: "read", objectId: chair },
      { kind: "rest" },
      { kind: "show", pieceId: piece.id, personId: boId },
      { kind: "pass", pieceId: piece.id, personId: boId },
      { kind: "play", pieceId: piece.id },
    ]),
  );
  const { scene } = menuOf(ada);
  expect(scene.others).toContainEqual({ id: piece.id, name: piece.name });
  expect(scene.exits.find(({ name }) => name === "north")?.description).toContain(
    "A lock holds the way north shut.",
  );

  // A player's app reads every offered act as the named act it is.
  const disclosure = { voiceMode: "interpreted", text: "AI decision" };
  for (const act of actsOf(ada))
    expect(
      decodeRefereeRuling({ changed: true, reason: "Played.", disclosure, act }, "ruling").act,
    ).toEqual(act);

  // A chosen one is played as the named act, and what it opens can then be answered.
  const ruled = (game: typeof ada, act: GameAction) =>
    game.act({ kind: "referee", action: "as I say", ruling: { kind: "act", act } });
  expect(ruled(ada, { kind: "unfasten", target: "north" }).refusal).toBeUndefined();
  expect(ada.read().fastenings).toMatchObject([{ target: "north", condition: "open" }]);
  expect(ruled(ada, { kind: "claim", objectId: chair }).refusal).toBeUndefined();
  expect(actsOf(ada)).toContainEqual({ kind: "allow", objectId: chair, personId: boId });
  expect(ruled(ada, { kind: "give", objectId: hammer, characterId: boId }).refusal).toBeUndefined();
  expect(actsOf(ada)).toContainEqual({ kind: "let-go" });
  const yes: GameAction = {
    kind: "accept",
    personId: adaId,
    help: "give",
    objectId: hammer,
  };
  expect(actsOf(bo)).toEqual(expect.arrayContaining([yes, { kind: "decline", personId: adaId }]));
  expect(ruled(bo, yes).refusal).toBeUndefined();
  expect(bo.read().inventory.map(({ name }) => name)).toEqual(["Hammer"]);

  // The pilot's know-how can be asked for by the name the menu gives it, then taught on.
  expect(ada.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  // From another room, Ada can still let Bo damage the chair she claimed.
  const allow: GameAction = { kind: "allow", objectId: chair, personId: boId };
  expect(actsOf(ada)).toContainEqual(allow);
  expect(menuOf(ada).scene.others).toContainEqual({ id: chair, name: "Chair" });
  expect(ruled(ada, allow).refusal).toBeUndefined();
  expect(actsOf(ada)).toEqual(
    expect.arrayContaining([
      { kind: "hush", characterId: "beacon.pilot" },
      { kind: "shove", characterId: "beacon.pilot" },
    ]),
  );
  const learn: GameAction = { kind: "learn", knowHow: "knots", from: "beacon.pilot" };
  expect(actsOf(ada)).toContainEqual(learn);
  expect(menuOf(ada).scene.others).toContainEqual({ id: "knots", name: "tying a sheet bend" });
  expect(ruled(ada, learn).refusal).toBeUndefined();
  expect(actsOf(ada)).toContainEqual({ kind: "teach", knowHow: "knots", to: "beacon.pilot" });
});

it("offers force on a way braced from its unseen side, and names nothing of what holds it", async () => {
  const { world, issuer } = await sharedLighthouse({}, [
    { subject: "beacon.chair", fact: "mass", status: "confirmed", value: 20_000 },
    { subject: "beacon.chair", fact: "material", status: "confirmed", value: "wood" },
  ]);
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  const objectId = id("beacon.chair");
  const force: GameAction = { kind: "force", target: "south" };
  const menu = () => {
    const asked = bo.referee({ action: "put my shoulder to the south door" });
    if (!asked.ok) throw new Error(JSON.stringify(asked.refusal));
    return asked.request;
  };
  expect(bo.act({ kind: "move", exit: "north" }).refusal).toBeUndefined();
  const open = menu();
  expect(open.offers).toContainEqual({ kind: "act", act: force });
  expect(ada.act({ kind: "pickup", objectId }).refusal).toBeUndefined();
  expect(ada.act({ kind: "brace", objectId, exit: "north" }).refusal).toBeUndefined();
  // The same list, braced or not: it gives nothing away.
  expect(menu()).toEqual(open);
  const forced = bo.act({
    kind: "referee",
    action: "put my shoulder to the south door",
    ruling: { kind: "act", act: force },
  });
  expect([forced.refusal, forced.ruling?.act]).toEqual([undefined, force]);
  expect(bo.act({ kind: "move", exit: "south" }).refusal).toBeUndefined();
});

it("offers a grouped tool shown on its own in the light", async () => {
  const tools = ["beacon.hammer", "beacon.axe-01"];
  const { world, issuer } = await sharedLighthouse({}, [], (policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) =>
      space.id === "beacon.hall"
        ? { ...space, dark: true, exits: space.exits.map((exit) => ({ ...exit, lit: true })) }
        : space,
    ),
    entities: policy.entities.map((item) =>
      tools.includes(item.id)
        ? { ...item, group: "tools", discoverBy: "touch" as const, toolUses: ["pry" as const] }
        : item,
    ),
  }));
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const axe = id("visitor-object-9");
  const menu = () => {
    const asked = ada.referee({ action: "pry the south door open with the axe" });
    if (!asked.ok) throw new Error(JSON.stringify(asked.refusal));
    return asked.request;
  };
  // The axe is found by touch in the dark hall, then carried into the lit gallery.
  for (const action of [
    { kind: "touch" },
    { kind: "pickup", objectId: axe },
    { kind: "move", exit: "north" },
  ] satisfies GameAction[])
    expect(ada.act(action).refusal).toBeUndefined();
  expect(ada.read().inventory.map(({ id }) => id)).toEqual([axe]);
  expect(menu().scene.things).toContainEqual(
    expect.objectContaining({ id: axe, name: "Axe", carried: true }),
  );
  const force: GameAction = { kind: "force", target: "south", toolId: axe };
  const claim: GameAction = { kind: "claim", objectId: axe };
  const drop: GameAction = { kind: "drop", objectId: axe };
  for (const act of [force, claim, drop])
    expect(menu().offers).toContainEqual({ kind: "act", act });
  expect(ada.availableActions()).toContainEqual(drop);
  const ruled = (act: GameAction) =>
    ada.act({ kind: "referee", action: "as I say", ruling: { kind: "act", act } });
  expect(ruled(claim).ruling).toMatchObject({ changed: true, act: claim });
  expect(ruled(force).ruling?.act).toEqual(force);
});

it("keeps a thing that reads only as its group off the list", async () => {
  const { world, issuer } = await sharedLighthouse({}, [], (policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "beacon.hammer" || item.id === "beacon.axe-01"
        ? { ...item, group: "tools" }
        : item,
    ),
  }));
  const menu = world.start(issuer, { name: "Ada" }).referee({ action: "take a tool" });
  if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
  expect(JSON.stringify(menu.request.scene.things)).not.toMatch(/tools|visitor-group|Hammer|Axe/u);
});
