import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createPrivateGameWorld, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import type { GameAction, GameAnswer, PlayableGameSession } from "../src/private-game.js";
import { hummingCaveSource } from "./fixtures/humming-cave.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";

/** The humming cave for three visitors: a lantern in the daylit hut, the stone hidden in the dark seep. */
async function humming() {
  const source = await hummingCaveSource();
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
      policy: {
        ...policy,
        game: { ...policy.game!, visitors: { maximum: 3 } },
        spaceDefinitions: validated.value.spaces,
      },
    },
    issuer,
  );
  const ada = world.start(issuer, { name: "Ada" });
  const join = (name: string) => {
    const joined = world.join(issuer, ada, { name });
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  };
  return { issuer, world, ada, bo: join("Bo"), cal: join("Cal") };
}

const id = (objectId: string) => decodeOpaqueId(objectId, "ObjectId");
const move = (exit: string) => ({ kind: "move", exit }) as const;
const recall = (objectId: string) => ({ kind: "recall", objectId: id(objectId) }) as const;
const take = (objectId: string) => ({ kind: "pickup", objectId: id(objectId) }) as const;
const lantern = { target: "lantern" } as const;
const names = (answer: GameAnswer) =>
  answer.look.ok ? answer.look.entities.map(({ name }) => name) : [];
const notHeld = { code: "not-held", reason: "No other visitor holds that." };
function play(session: PlayableGameSession, ...actions: GameAction[]) {
  for (const action of actions) expect(session.act(action).refusal).toBeUndefined();
}

it("calls back at the entry what a visitor who left carried last, and nothing a present one did", async () => {
  const { world, ada, bo, cal } = await humming();
  expect(ada.act(recall("shelf")).refusal).toEqual(notHeld);
  play(bo, take("cave.lantern"), move("mouth"), { kind: "light", ...lantern }, move("seep"));
  bo.leave();
  // Cal cannot pass the dark mouth without the lantern Bo left burning in the seep.
  play(cal, move("mouth"));
  expect(cal.act(move("seep")).refusal?.code).toBe("too-dark");
  play(cal, move("hut"));
  const back = cal.act(recall("lantern"));
  expect(back.refusal).toBeUndefined();
  expect(names(back)).toContain("lantern");
  // It still burns, as Bo left it.
  play(cal, take("lantern"), move("mouth"), move("seep"));
  play(cal, { kind: "extinguish", ...lantern }, { kind: "touch" }, take("stone"));
  play(cal, move("mouth"), move("hut"), { kind: "drop", objectId: id("stone") });
  // Ada carries the stone last now: while she stays, it is not called back.
  play(ada, take("stone"), { kind: "drop", objectId: id("stone") });
  expect(cal.act(recall("stone")).refusal).toEqual({
    code: "not-held",
    reason: "No other visitor holds that. Since you last looked, Ada dropped the stone.",
  });
  ada.leave();
  const home = cal.act(recall("stone"));
  expect(home.refusal).toBeUndefined();
  expect(names(home)).not.toContain("stone");
  expect(world.replay(cal.snapshot().journal)).toEqual(ada.snapshot());
});

it("shows a found thing carried out to everyone in the light, and hides it again at home or in the dark", async () => {
  const { issuer, world, ada, bo, cal } = await humming();
  const guests = new Map(ada.visitors().map(({ guestId, name }) => [name, guestId]));
  play(bo, take("lantern"), move("mouth"), { kind: "light", ...lantern }, move("seep"));
  expect(names(bo.read())).not.toContain("stone");
  play(bo, { kind: "extinguish", ...lantern }, { kind: "touch" }, take("stone"), move("mouth"));
  play(bo, move("hut"), { kind: "drop", objectId: id("stone") });
  bo.leave();
  // Out of its seep and in daylight, Ada and Cal see the stone by name, though neither found it.
  expect(names(ada.read())).toContain("stone");
  const before = cal.read();
  expect(names(before)).toContain("stone");
  // A recall tells Cal nothing: refused just as for a thing that is not there.
  for (const named of ["stone", "cave.stone", "visitor-object-1", "ghost"])
    expect(cal.act(recall(named)).refusal).toEqual(notHeld);
  expect(cal.read()).toEqual(before);
  // Ada takes it, so has found it, and drops it in the dark mouth.
  play(ada, take("stone"), move("mouth"));
  expect(ada.read().light).toBe("dark");
  expect(ada.read().inventory.map(({ name }) => name)).toEqual(["stone"]);
  play(ada, { kind: "drop", objectId: id("stone") });
  // In the dark Cal, who never found it, cannot reach it; in the lantern's light he sees it.
  play(cal, move("mouth"));
  expect(cal.act(take("stone")).refusal?.code).toBe("unknown-target");
  play(cal, move("hut"), take("lantern"), move("mouth"), { kind: "light", ...lantern });
  expect(names(cal.read())).toContain("stone");
  // Back in its seep it is hidden again from Cal, though the lantern lights it.
  play(ada, take("stone"), move("seep"), { kind: "drop", objectId: id("stone") });
  play(cal, move("seep"));
  expect(names(cal.read())).not.toContain("stone");
  expect(names(ada.read())).toContain("stone");
  // Resume and replay give the same answers.
  const { journal } = ada.snapshot();
  expect(world.replay(journal)).toEqual(ada.snapshot());
  const resumed = world.resume(issuer, journal);
  expect(resumed.read()).toEqual(ada.read());
  expect(resumed.visitor(guests.get("Cal")!)?.read()).toEqual(cal.read());
});
