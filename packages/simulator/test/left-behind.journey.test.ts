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
import { editVisitorPolicy } from "./fixtures/winnability.js";

type Policy = ReturnType<typeof parseVisitorPolicy>;

/** The humming cave for three visitors: a lantern in the daylit hut, the stone hidden in the dark seep. */
async function humming(edit?: (policy: Policy) => Policy) {
  const source = await hummingCaveSource();
  // These journeys drop and hand over the stone: lift the rule that keeps the cave's search small
  // by letting the stone be put down only by leaving with it.
  await editVisitorPolicy(source, (policy) => {
    const { mobility } = policy;
    const free = mobility
      ? {
          ...policy,
          mobility: {
            ...mobility,
            bindings: mobility.bindings.filter(({ policyId }) => policyId !== "cave-stone"),
          },
        }
      : policy;
    return edit ? edit(free) : free;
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

it("keeps a thing in a carried container with whoever carried the container last", async () => {
  // Here the lantern may be packed and put down, and the stone holds it.
  const { ada, bo, cal } = await humming((policy) => ({
    ...policy,
    mobility: {
      ...policy.mobility!,
      archetypes: policy.mobility!.archetypes.map((kind) =>
        kind.id === "cave.portable" ? { ...kind, container: { open: true } } : kind,
      ),
      bindings: policy.mobility!.bindings.filter(({ policyId }) => policyId !== "cave-lantern"),
    },
  }));
  play(ada, take("lantern"), move("mouth"), { kind: "light", ...lantern }, move("seep"));
  play(ada, { kind: "extinguish", ...lantern }, { kind: "touch" }, take("stone"));
  play(ada, { kind: "put", objectId: id("lantern"), containerId: id("stone") });
  play(ada, move("mouth"), move("hut"));
  ada.leave();
  // Bo carries the stone, the lantern in it, and puts it down: he carried the lantern last.
  play(bo, take("stone"), { kind: "drop", objectId: id("stone") });
  expect(cal.act(recall("lantern")).refusal?.code).toBe("not-held");
  bo.leave();
  expect(cal.act(recall("lantern")).refusal).toBeUndefined();
});

it("shows a found thing carried out by its name even when it belongs to a group", async () => {
  const { ada, bo } = await humming((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "cave.stone" ? { ...item, group: "rocks" } : item,
    ),
  }));
  play(bo, take("lantern"), move("mouth"), { kind: "light", ...lantern }, move("seep"));
  play(bo, { kind: "extinguish", ...lantern }, { kind: "touch" }, take("stone"), move("mouth"));
  play(bo, move("hut"), { kind: "drop", objectId: id("stone") });
  bo.leave();
  expect(names(ada.read())).toContain("stone");
  expect(names(ada.read())).not.toContain("rocks");
  play(ada, take("stone"));
});

it("finds nothing for a visitor handed a hidden thing in the dark", async () => {
  const { ada, cal } = await humming();
  play(ada, take("lantern"), move("mouth"), { kind: "light", ...lantern });
  play(cal, move("mouth"));
  play(ada, move("seep"), { kind: "extinguish", ...lantern }, { kind: "touch" }, take("stone"));
  // Out of its seep, the stone is shown, but the mouth is dark.
  play(ada, move("mouth"));
  expect(cal.read().light).toBe("dark");
  play(ada, { kind: "give", objectId: id("stone"), characterId: "visitor-person-3" });
  // A gift to a visitor waits for their yes, which names the offer as Cal's together lists it.
  const offer = cal.read().together?.find(({ help }) => help === "give");
  expect(offer?.objectId).toBeDefined();
  play(cal, {
    kind: "accept",
    personId: offer!.person.id,
    help: "give",
    objectId: id(offer!.objectId!),
  });
  expect(cal.read().inventory).toEqual([]);
  expect(cal.act({ kind: "drop", objectId: id("stone") }).refusal?.code).toBe("unknown-target");
});

it("tells a visitor who never found a thing nothing of its recall", async () => {
  const { ada, bo, cal } = await humming();
  play(bo, take("lantern"), move("mouth"), { kind: "light", ...lantern }, move("seep"));
  play(bo, { kind: "extinguish", ...lantern }, { kind: "touch" }, take("stone"), move("mouth"));
  play(bo, move("hut"), { kind: "drop", objectId: id("stone") });
  // Ada takes the stone in the light, so has found it, and hands it back before Bo leaves.
  play(ada, take("stone"), {
    kind: "give",
    objectId: id("stone"),
    characterId: "visitor-person-2",
  });
  // Bo takes it only with a yes, naming it as Bo's together lists the offer.
  const offer = bo.read().together?.find(({ help }) => help === "give");
  play(bo, {
    kind: "accept",
    personId: "visitor-person-1",
    help: "give",
    objectId: id(offer!.objectId!),
  });
  bo.leave();
  const handle = cal.read().look;
  const stone = handle.ok ? handle.entities.find(({ name }) => name === "stone")?.id : undefined;
  expect(stone).toBeDefined();
  play(cal, take("lantern"));
  play(ada, recall("stone"));
  const refused = cal.act({ kind: "pickup", objectId: stone! }).refusal;
  expect(refused).toBeDefined();
  expect(refused?.reason).not.toContain("Since you last looked");
});

it("still resumes a game saved when a recall did not ask whether the caller found the thing", async () => {
  const { world, ada, bo } = await humming();
  play(bo, take("lantern"), move("mouth"), { kind: "light", ...lantern }, move("seep"));
  play(bo, { kind: "extinguish", ...lantern }, { kind: "touch" }, take("stone"));
  play(bo, move("mouth"), move("hut"));
  // Ada never found the stone, so today she cannot call it back.
  expect(ada.act(recall("stone")).refusal).toEqual(notHeld);
  const { journal } = ada.snapshot();
  // An earlier version accepted it, journaled as a recall of the lantern is.
  expect(ada.act(recall("lantern")).refusal).toBeUndefined();
  const recalledLantern = ada.snapshot().journal.slice(journal.length);
  const old = [
    ...journal,
    ...JSON.parse(
      JSON.stringify(recalledLantern)
        .replaceAll("cave.lantern", "cave.stone")
        .replaceAll("lantern", "stone"),
    ),
  ];
  const resumed = world.replay(old);
  expect(resumed.journal).toEqual(old);
});

it("keeps a leaver's things a leaver's in the shared search, whatever name a visitor has", async () => {
  const { issuer, world } = await humming();
  const play = world.sharedPlay(issuer);
  // A persona a binding names may be called anything, `guest-1-left` too.
  let at = play.join(play.initial("guest-1"), "guest-1-left");
  const next = play.act(at, "guest-1", take("lantern"));
  expect(next).toBeDefined();
  at = play.join(play.leave(next!, "guest-1"), "guest-1");
  // The lantern guest-1 left behind is called back by the one who stayed.
  expect(play.act(at, "guest-1-left", recall("lantern"))).toBeDefined();
});
