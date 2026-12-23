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
    { changed: false, reason: "You smell nothing." },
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
