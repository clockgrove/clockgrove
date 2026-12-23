import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createPrivateGameWorld, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import type { GameAnswer, PlayableGameSession } from "../src/private-game.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

async function lighthouse() {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    game: { visitors: { maximum: 3 } },
  }));
  const ports = { sha256: sha256Hex };
  const packPorts = createSimulatorPackPorts(ports);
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
  const join = (game: PlayableGameSession, name: string) => {
    const joined = world.join(issuer, game, { name });
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  };
  return { issuer, world, join };
}

const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const north = { kind: "move", exit: "north" } as const;
const south = { kind: "move", exit: "south" } as const;
const names = (answer: GameAnswer) =>
  answer.look.ok ? answer.look.entities.map(({ name }) => name) : [];
const left = { code: "left", reason: "You have left this game." };
const notStarter = {
  code: "not-starter",
  reason: "Only the visitor who leads this game can do that.",
};
const unknown = { code: "unknown-visitor", reason: "No other visitor here has that id." };

it("lets a visitor leave: what they held lies where they stood, the game goes on and the next visitor leads", async () => {
  const { issuer, world, join } = await lighthouse();
  const ada = world.start(issuer, { name: "Ada" });
  const bo = join(ada, "Bo");
  const cal = join(ada, "Cal");
  expect(world.join(issuer, ada, { name: "Dee" })).toMatchObject({
    ok: false,
    refusal: { code: "game-full" },
  });
  bo.act({ kind: "pickup", objectId: hammer });
  expect(bo.act(north).look).toMatchObject({ name: "Chart gallery" });
  expect(bo.leave().refusal).toBeUndefined();
  expect(ada.visitors()).toEqual([
    { guestId: "guest-1", name: "Ada" },
    { guestId: "guest-3", name: "Cal" },
  ]);
  expect(ada.visitor("guest-2")).toBeUndefined();
  expect(bo.act(south).refusal).toEqual(left);
  expect(bo.leave().refusal).toEqual(left);
  const there = cal.act(north);
  expect(names(there)).toContain("Hammer");
  expect([there.turn, ada.standing().turns]).toEqual([1, 3]);
  expect(cal.remove("guest-1").refusal).toEqual(notStarter);
  expect(ada.leave().refusal).toBeUndefined();
  // Ada's seat frees, and Cal, who joined first of those left, leads.
  const dee = join(cal, "Dee");
  expect(dee.remove("guest-3").refusal).toEqual(notStarter);
  expect(cal.remove("guest-4").refusal).toBeUndefined();
  expect(cal.leave().refusal).toEqual({
    code: "last-visitor",
    reason: "You are the only visitor here; the game stays yours.",
  });
  const { journal } = cal.snapshot();
  expect(journal.filter((entry) => entry.kind === "left")).toEqual([
    { kind: "left", guestId: "guest-2" },
    { kind: "left", guestId: "guest-1" },
    { kind: "left", guestId: "guest-4", by: "guest-3" },
  ]);
  expect(world.replay(journal)).toEqual(ada.snapshot());
  expect(world.resume(issuer, journal).visitors()).toEqual([{ guestId: "guest-3", name: "Cal" }]);
});

it("lets the leading visitor remove another, whose session is then refused", async () => {
  const { issuer, world, join } = await lighthouse();
  const ada = world.start(issuer, { name: "Ada" });
  expect(ada.leave().refusal?.code).toBe("last-visitor");
  const bo = join(ada, "Bo");
  expect(bo.remove("guest-1").refusal).toEqual(notStarter);
  expect(ada.remove("guest-1").refusal).toEqual(unknown);
  expect(ada.remove("guest-9").refusal).toEqual(unknown);
  expect(ada.remove("guest-2").refusal).toBeUndefined();
  const { journal } = ada.snapshot();
  expect(journal.at(-1)).toEqual({ kind: "left", guestId: "guest-2", by: "guest-1" });
  expect(bo.act(north).refusal).toEqual(left);
  expect(bo.hint()).toEqual({ refusal: { code: "no-hint", reason: "You have left this game." } });
  expect(ada.undo().refusal?.code).toBe("shared-game");
  expect(world.replay(journal)).toEqual(ada.snapshot());
  expect(world.resume(issuer, journal).visitors()).toEqual([{ guestId: "guest-1", name: "Ada" }]);
});

it("calls back at the entry a thing another visitor holds, and tells its holder", async () => {
  const { issuer, world, join } = await lighthouse();
  const ada = world.start(issuer, { name: "Ada" });
  const recall = (objectId: string) =>
    ({ kind: "recall", objectId: decodeOpaqueId(objectId, "ObjectId") }) as const;
  expect(ada.act(recall("hammer")).refusal?.code).toBe("policy-denied");
  const bo = join(ada, "Bo");
  bo.act({ kind: "pickup", objectId: hammer });
  bo.act(north);
  ada.act(north);
  expect(ada.act(recall("hammer")).refusal).toEqual({
    code: "not-at-entry",
    reason: "You can call things back only at the Lighthouse hall.",
  });
  ada.act(south);
  const back = ada.act(recall("HAMMER"));
  expect(back.refusal).toBeUndefined();
  expect(names(back)).toContain("Hammer");
  expect(bo.read().inventory).toEqual([]);
  expect(bo.perceptions().at(-1)?.perception).toEqual({
    kind: "recalled",
    text: "The Hammer left you: Ada called it back.",
  });
  expect(ada.act(recall("beacon.hammer")).refusal).toEqual({
    code: "not-held",
    reason: "No other visitor holds that.",
  });
  const { journal } = ada.snapshot();
  expect(world.replay(journal)).toEqual(ada.snapshot());
});
