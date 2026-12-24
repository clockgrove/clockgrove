// test-tier: 0
// test-seconds: 2
// test-claim: In Bellwater, free text ruled to the gate's and the wax latch's acts does what the
//  guards allow, a refused act, no act or an unlisted act spends no turn, and the journal keeps
//  the named acts for replay without a model.
import { join } from "node:path";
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
  type RefereeRuling,
  seedGenesis,
} from "../src/index.js";
import { loadPack, REPO_ROOT } from "./conformance/pack-source.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

async function bellwater() {
  const { source } = await loadPack(join(REPO_ROOT, "examples/world-packs/bellwater"));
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
  const issuer = { issue: () => ({ gameId: "bellwater", guestId: "guest" }) };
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
  const melted = ruled(melt, { kind: "act", act: opens });
  expect([melted.answer.refusal, melted.spent]).toEqual([undefined, 1]);
  named({ kind: "move", exit: "vault" });

  // The journal keeps the named acts: replay, resume and copies never ask a model.
  const { journal } = game.snapshot();
  expect(JSON.stringify(journal)).not.toMatch(/unlock|melt|referee/u);
  expect(world.replay(journal)).toEqual(game.snapshot());
  expect(world.resume(issuer, journal).read()).toEqual(game.read());
});

async function sharedLighthouse() {
  const source = await lighthouseSource((policy) => ({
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
    },
  }));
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
      policy: { ...policy, spaceDefinitions: validated.value.spaces },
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
