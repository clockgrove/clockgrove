import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createPrivateGameWorld, createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

async function lighthouse(edit: Parameters<typeof lighthouseSource>[0]) {
  const source = await lighthouseSource(edit);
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
  const definition = {
    state: seeded.value.bundle.state,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  } as const;
  return { issuer, world: createPrivateGameWorld(definition, issuer) };
}

const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const north = { kind: "move", exit: "north" } as const;
const up = { kind: "move", exit: "up" } as const;
const stopped = { kind: "sound-stopped", soundId: "hum" } as const;

it("lets two named visitors share one game: own places, things and finds, a hum heard across rooms, one score", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) => ({
      ...item,
      ...(item.id === hammer ? { light: true } : {}),
      ...(item.id === "beacon.axe-01" ? { discoverBy: "listen" as const } : {}),
    })),
    standingSounds: [
      {
        id: "hum",
        spaceId: "beacon.tower",
        radius: 2,
        silentWhenBurningIn: ["beacon.tower"],
        description: "A low hum.",
        stopped: "The hum stops.",
        returned: "The hum returns.",
      },
    ],
    game: {
      visitors: { maximum: 2 },
      points: [
        { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
        { id: "quiet", when: stopped },
      ],
      win: { points: ["charts", "quiet"] },
      hints: {
        policy: "authored",
        points: [
          { point: "charts", nudge: "Go north.", pointer: "Go north.", answer: "Go north." },
          { point: "quiet", nudge: "TOWER", pointer: "TOWER", answer: "TOWER" },
        ],
      },
    },
  }));
  expect(world.nameRefusal("  ")).toEqual({
    code: "name-invalid",
    reason: "A name is 1 to 64 characters of plain text.",
  });
  const ada = world.start(issuer, { name: " Ada " });
  const taken = { code: "name-taken", reason: "That name is already used in this game." };
  for (const name of ["lighthouse HALL", "hammer", "ADA"])
    expect(world.join(issuer, ada, { name })).toEqual({ ok: false, refusal: taken });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const bo = joined.session;
  expect(world.join(issuer, bo)).toEqual({
    ok: false,
    refusal: { code: "game-full", reason: "This game has no room for another visitor." },
  });
  expect(ada.visitors()).toEqual([
    { guestId: "guest-1", name: "Ada" },
    { guestId: "guest-2", name: "Bo" },
  ]);
  expect(ada.visitor("guest-2")).toBe(bo);

  // Bo listens in the hall and finds the axe; Ada, beside him, has found nothing.
  expect(bo.act({ kind: "listen" }).found).toEqual([{ id: "visitor-object-9", name: "Axe" }]);
  const names = (answer: ReturnType<typeof ada.read>) =>
    answer.look.ok ? answer.look.entities.map(({ name }) => name) : [];
  expect(names(bo.read())).toContain("Axe");
  expect(names(ada.read())).not.toContain("Axe");

  // Bo takes the lantern-hammer north and up; Ada stays in the hall.
  bo.act({ kind: "pickup", objectId: hammer });
  expect(bo.act(north)).toMatchObject({ guestId: "guest-2", score: 1 });
  const tower = bo.act(up);
  expect(tower).toMatchObject({ look: { spaceId: "beacon.tower" }, inventory: [{ id: hammer }] });
  expect(ada.read()).toMatchObject({ guestId: "guest-1", score: 1, inventory: [] });
  expect(ada.read().look).toMatchObject({ spaceId: "beacon.hall" });

  // A hint for each visitor is chosen from what that visitor has seen.
  const asked = bo.snapshot().journal.length;
  expect(bo.hint()).toEqual({ hint: { level: "nudge", text: "TOWER", cost: 0 } });
  expect(ada.hint()).toEqual({
    hint: { level: "nudge", text: "Something you haven't found yet would help.", cost: 0 },
  });

  const lit = bo.act({ kind: "light", target: hammer });
  const won = { outcome: "won", score: 2, maximumScore: 2 };
  expect(lit).toMatchObject(won);
  expect(ada.read()).toMatchObject({ ...won, sounds: [] });
  const journal = ada.snapshot().journal;
  const light = journal.findIndex(
    (entry) => entry.kind === "action" && entry.action.kind === "light",
  );
  expect(journal.slice(light + 1)).toEqual([
    {
      kind: "hearing",
      cause: light + 1,
      hearing: {
        ...stopped,
        personaId: "guest-1",
        spaceId: "beacon.hall",
        commandId: String(light + 1),
        text: "The hum stops.",
      },
    },
    {
      kind: "hearing",
      cause: light + 1,
      hearing: {
        ...stopped,
        personaId: "guest-2",
        spaceId: "beacon.tower",
        commandId: String(light + 1),
        text: "The hum stops.",
      },
    },
    // The first hearing in the kernel's listener order earns the point: Ada's, in the hall.
    { kind: "point", id: "quiet", cause: light + 2, by: "guest-1" },
  ]);
  expect(journal.filter((entry) => entry.kind === "point")).toHaveLength(2);
  const own = { kind: "sound-stopped", text: "The hum stops.", cause: light + 1, act: "light" };
  expect(lit.changes).toEqual([{ ...own, position: light + 3 }]);
  expect(ada.whySounds()).toEqual([{ ...own, position: light + 2 }]);
  expect(ada.why()).toEqual(bo.why());
  expect(bo.why()).toEqual([
    {
      id: "charts",
      cause: 5,
      event: { kind: "moved", spaceId: "beacon.gallery" },
      by: "guest-2",
    },
    { id: "quiet", cause: light + 2, event: stopped, by: "guest-1" },
  ]);
  expect(journal.slice(1, 3)).toEqual([
    { kind: "joined", guestId: "guest-2", name: "Bo" },
    {
      kind: "action",
      action: { kind: "listen" },
      event: { kind: "sensed", sense: "listen" },
      facts: expect.any(Array),
      by: "guest-2",
    },
  ]);
  expect(journal.slice(asked)).toContainEqual({ kind: "hint-request", by: "guest-1" });
  expect(
    journal.filter((entry) => entry.kind === "action").every((entry) => entry.by === "guest-2"),
  ).toBe(true);

  const shared = {
    code: "shared-game",
    reason: "Undo and starting over end once someone joins the game.",
  };
  expect(ada.undo()).toEqual({ ...ada.read(), refusal: shared });
  expect(bo.startOver()).toEqual({ ...bo.read(), refusal: shared });
  expect(bo.act({ kind: "move", exit: "down" }).refusal).toEqual({
    code: "won",
    reason: "The game is over: it was won.",
  });
  expect(ada.snapshot().journal).toEqual(journal);

  expect(world.replay(journal)).toEqual(ada.snapshot());
  const resumed = world.resume(issuer, journal);
  expect(resumed.read()).toEqual(ada.read());
  expect(resumed.visitor("guest-2")?.read()).toEqual(bo.read());
  expect(resumed.visitor("guest-2")?.snapshot()).toEqual(bo.snapshot());
});

it("refuses a second visitor in a game for one", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    game: { visitors: { maximum: 1 } },
  }));
  const game = world.start(issuer);
  expect(world.join(issuer, game, { name: "Bo" })).toEqual({
    ok: false,
    refusal: { code: "single-visitor", reason: "This game is for one visitor." },
  });
  expect(game.visitors()).toEqual([{ guestId: "guest-1" }]);
});
