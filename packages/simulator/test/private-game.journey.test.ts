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

async function lighthouse(
  edit: Parameters<typeof lighthouseSource>[0] = (policy) => ({
    ...policy,
    game: {
      points: [
        { id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } },
        { id: "lens", when: { kind: "moved", spaceId: "beacon.tower" } },
      ],
      win: { points: ["charts", "lens"] },
    },
  }),
) {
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

const north = { kind: "move", exit: "north" } as const;
const up = { kind: "move", exit: "up" } as const;
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const pickup = { kind: "pickup", objectId: hammer } as const;

it("isolates two trusted guests carrying the same hammer through independent wins", async () => {
  const { issuer, world } = await lighthouse();
  expect(() => world.start({ ...issuer })).toThrow("Untrusted game issuer");
  const first = world.start(issuer);
  const second = world.start(issuer);
  const hall = first.read().look;
  const seen = hall.ok ? hall.entities.find(({ id }) => id === hammer) : undefined;
  const held = { id: hammer, name: "Hammer", description: "A claw hammer with a worn ash handle." };
  expect(seen && { id: seen.id, name: seen.name, description: seen.description }).toEqual(held);
  expect(first.act(pickup)).toMatchObject({
    gameId: "game-1",
    guestId: "guest-1",
    inventory: [{ id: hammer }],
  });
  const gallery = first.act(north);
  expect(gallery.look).toMatchObject({ spaceId: "beacon.gallery" });
  expect(gallery.inventory).toEqual([held]);
  expect(second.read()).toMatchObject({
    gameId: "game-2",
    guestId: "guest-2",
    turn: 0,
    score: 0,
    inventory: [],
    look: { spaceId: "beacon.hall" },
  });
  expect(second.act(pickup).inventory.map(({ id }) => id)).toEqual([hammer]);
  expect(first.act(up)).toMatchObject({
    outcome: "won",
    turn: 3,
    score: 2,
    maximumScore: 2,
    look: { spaceId: "beacon.tower" },
  });
  expect(second.act(north)).toMatchObject({ outcome: "playing", turn: 2, score: 1 });
  expect(second.act(up).outcome).toBe("won");
  expect(first.snapshot().possessions).toEqual([
    { objectId: hammer, holder: { kind: "persona", personaId: "guest-1" } },
  ]);
});

it("counts only successful actions and explains each active point once by journal position", async () => {
  const { issuer, world } = await lighthouse();
  const game = world.start(issuer);
  expect(game.act(up)).toMatchObject({ turn: 0, refusal: { code: "no-exit" } });
  game.act(north);
  game.act({ kind: "move", exit: "south" });
  game.act(north);
  expect(game.read()).toMatchObject({ turn: 3, score: 1 });
  expect(game.why()).toEqual([
    { id: "charts", cause: 2, event: { kind: "moved", spaceId: "beacon.gallery" } },
  ]);
  expect(game.act(up)).toMatchObject({ turn: 4, outcome: "won", score: 2 });
  expect(game.why()).toEqual([
    { id: "charts", cause: 2, event: { kind: "moved", spaceId: "beacon.gallery" } },
    { id: "lens", cause: 6, event: { kind: "moved", spaceId: "beacon.tower" } },
  ]);
  expect(game.act({ kind: "move", exit: "down" })).toMatchObject({
    refusal: { code: "won" },
    turn: 4,
  });
  expect(game.snapshot().journal.filter((entry) => entry.kind === "point")).toEqual([
    { kind: "point", id: "charts", cause: 2 },
    { kind: "point", id: "lens", cause: 6 },
  ]);
});

it("replays a winning crossing and its undo without erasing the award or moving the carried hammer", async () => {
  const { issuer, world } = await lighthouse();
  const game = world.start(issuer);
  game.act(pickup);
  game.act(north);
  const winningMove = { ...up, toolId: undefined };
  game.act(winningMove);
  const won = game.snapshot();
  expect(game.undo()).toMatchObject({
    turn: 2,
    score: 1,
    outcome: "playing",
    look: { spaceId: "beacon.gallery" },
  });
  const undone = game.snapshot();
  expect(undone.state?.entities.find((entity) => entity.objectId === hammer)?.spaceId).toBe(
    "beacon.gallery",
  );
  expect(undone.journal).toEqual([...won.journal, { kind: "undo", action: 5 }]);
  expect(world.replay(undone.journal)).toStrictEqual(undone);
  expect(undone.journal[4]).toStrictEqual({
    kind: "action",
    action: { kind: "move", exit: "up" },
    event: { kind: "moved", spaceId: "beacon.tower" },
  });
  expect(() => world.replay(undone.journal.filter((entry) => entry.kind !== "point"))).toThrow(
    "Inconsistent game journal",
  );
  expect(game.act(up).outcome).toBe("won");
  expect(game.why().at(-1)).toEqual({
    id: "lens",
    cause: 8,
    event: { kind: "moved", spaceId: "beacon.tower" },
  });
});

it("starts over after an event win and keeps previous turns outside the new undo history", async () => {
  const { issuer, world } = await lighthouse((policy) => ({ ...policy, game: { win: pickup } }));
  const game = world.start(issuer);
  const initial = game.read();
  const won = game.act(pickup);
  expect(won).toMatchObject({ outcome: "won", score: 0 });
  expect(won).not.toHaveProperty("maximumScore");
  expect(won).not.toHaveProperty("rank");
  expect(game.startOver()).toEqual(initial);
  expect(game.undo()).toEqual(initial);
  const restarted = game.snapshot();
  expect(restarted.journal.slice(-2)).toEqual([
    { kind: "start-over" },
    { kind: "undo", action: null },
  ]);
  expect(world.replay(restarted.journal)).toStrictEqual(restarted);
  restarted.journal.length = 0;
  expect(game.snapshot().journal).toHaveLength(4);
});

it("scores resolved placement handles even when a name matches another handle", async () => {
  const containerId = decodeOpaqueId("beacon.chest", "ObjectId");
  const placement = { kind: "put", objectId: hammer, containerId } as const;
  const axe = { ...placement, objectId: "visitor-object-9" };
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "beacon.axe-01" ? { ...item, name: hammer, discoverBy: "listen" as const } : item,
    ),
    game: {
      points: [
        { id: "hammer", when: placement },
        { id: "axe", when: { ...axe, objectId: "beacon.axe-01" } },
      ],
      win: { points: ["hammer"] },
    },
  }));
  const game = world.start(issuer);
  const guest = world.start(issuer);
  guest.act({ kind: "listen" });
  // The hammer's id is the axe's name, so the world issues the hammer a handle, never its name.
  const objectId = decodeOpaqueId("visitor-object-5", "ObjectId");
  expect(guest.availableActions()).toContainEqual({ kind: "pickup", objectId });
  expect(guest.act({ kind: "pickup", objectId }).inventory.map(({ id }) => id)).toEqual([hammer]);
  expect(guest.availableActions()).toContainEqual({ kind: "drop", objectId });
  game.act(pickup);
  game.act(north);
  game.act({ kind: "drop", objectId: hammer });
  game.act({ kind: "move", exit: "south" });
  game.act({ kind: "listen" });
  expect(game.act(pickup).inventory.map(({ id }) => id)).toEqual(["visitor-object-9"]);
  expect(game.act(placement)).toMatchObject({ turn: 7, score: 1, outcome: "playing" });
  const resumed = world.resume(issuer, game.snapshot().journal);
  expect(resumed.why()).toEqual([{ id: "axe", cause: 8, event: axe }]);
});

it("keeps distinct placement causes when light groups the objects after resume", async () => {
  const containerId = decodeOpaqueId("beacon.chest", "ObjectId");
  const put = { kind: "put", containerId } as const;
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
    entities: policy.entities.map((item) =>
      item.id === hammer || item.id === "beacon.axe-01"
        ? { ...item, group: "tools", discoverBy: "touch" as const }
        : { ...item, ...(item.id === containerId && { light: { flame: true, heat: true } }) },
    ),
    game: {
      points: [
        { id: "hammer", when: { ...put, objectId: hammer } },
        { id: "axe", when: { ...put, objectId: "beacon.axe-01" } },
      ],
    },
  }));
  const game = world.start(issuer);
  game.act({ kind: "touch" });
  for (const handle of ["visitor-object-5", "visitor-object-9"]) {
    const objectId = decodeOpaqueId(handle, "ObjectId");
    game.act({ kind: "pickup", objectId });
    game.act({ ...put, objectId });
  }
  const resumed = world.resume(issuer, game.snapshot().journal);
  expect(resumed.act({ kind: "light", target: containerId }).look).toMatchObject({
    name: "Lighthouse hall",
  });
  expect(resumed.why()).toEqual([
    { id: "hammer", cause: 4, event: { ...put, objectId: "visitor-object-5" } },
    { id: "axe", cause: 7, event: { ...put, objectId: "visitor-object-9" } },
  ]);
});

it("lists each carried thing once even when light groups them under one handle", async () => {
  const containerId = decodeOpaqueId("beacon.chest", "ObjectId");
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
    entities: policy.entities.map((item) =>
      item.id === hammer || item.id === "beacon.axe-01"
        ? { ...item, group: "tools", discoverBy: "touch" as const }
        : { ...item, ...(item.id === containerId && { light: { flame: true, heat: true } }) },
    ),
  }));
  const game = world.start(issuer);
  game.act({ kind: "touch" });
  for (const handle of ["visitor-object-5", "visitor-object-9"])
    game.act({ kind: "pickup", objectId: decodeOpaqueId(handle, "ObjectId") });
  const { inventory } = game.act({ kind: "light", target: containerId });
  expect(inventory).toHaveLength(2);
  expect(inventory[1]).toEqual(inventory[0]);
});

it("says a grouped light burns under the group's handle once it lights the room", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
    entities: policy.entities.map((item) =>
      item.id === hammer || item.id === "beacon.axe-01"
        ? {
            ...item,
            group: "tools",
            discoverBy: "touch" as const,
            ...(item.id === hammer && { light: { flame: true, heat: true } }),
          }
        : item,
    ),
  }));
  const game = world.start(issuer);
  game.act({ kind: "touch" });
  const lit = game.act({ kind: "light", target: decodeOpaqueId("visitor-object-5", "ObjectId") });
  expect(lit).toMatchObject({ turn: 2, light: "lantern" });
  expect(lit.look.ok && lit.look.entities).toContainEqual(
    expect.objectContaining({ id: "visitor-group-5", lit: true }),
  );
});

it("retrieves a placed hammer from the open chest after resume", async () => {
  const { issuer, world } = await lighthouse();
  const game = world.start(issuer);
  game.act(pickup);
  game.act({
    kind: "put",
    objectId: hammer,
    containerId: decodeOpaqueId("beacon.chest", "ObjectId"),
  });
  const resumed = world.resume(issuer, game.snapshot().journal);
  expect(resumed.availableActions()).toContainEqual(pickup);
  expect(resumed.act(pickup)).toMatchObject({ turn: 3, inventory: [{ id: hammer }] });
  expect(resumed.undo()).toMatchObject({ turn: 2, inventory: [] });
});

it("restores a discovered light, remembers crossed exits and undoes placement in the dark", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
    entities: policy.entities.map((item) => {
      if (item.id === hammer)
        return { ...item, discoverBy: "touch", light: { flame: true, heat: true } };
      if (item.id === "beacon.chest") return { ...item, discoverBy: "listen" };
      return item;
    }),
    game: { points: [{ id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } }] },
  }));
  const game = world.start(issuer);
  const initial = game.read();
  expect(initial.light).toBe("dark");
  expect(game.act(north)).toMatchObject({
    turn: 0,
    refusal: { code: "too-dark", reason: "It is too dark to find that way." },
  });
  expect(game.act(pickup)).toMatchObject({ turn: 0, refusal: { code: "unknown-target" } });
  expect(game.act({ kind: "listen" }).found).toEqual([{ id: "visitor-object-8", name: "Chest" }]);
  expect(game.act({ kind: "touch" }).found).toEqual([{ id: "visitor-object-5", name: "Hammer" }]);
  const objectId = decodeOpaqueId("visitor-object-5", "ObjectId");
  const containerId = decodeOpaqueId("visitor-object-8", "ObjectId");
  expect(game.act({ kind: "pickup", objectId }).inventory.map(({ id }) => id)).toEqual([objectId]);
  expect(game.act({ kind: "light", target: objectId })).toMatchObject({
    turn: 4,
    look: { name: "Lighthouse hall" },
    light: "lantern",
  });
  const { journal } = game.snapshot();
  expect(journal.flatMap((entry) => (entry.kind === "action" ? [entry.event] : []))).toEqual([
    { kind: "sensed", sense: "listen" },
    { kind: "sensed", sense: "touch" },
    { kind: "pickup", objectId: hammer },
    { kind: "sensed", sense: "light" },
  ]);
  expect(() => world.resume({ ...issuer }, journal)).toThrow("Untrusted game issuer");
  const continued = world.resume(issuer, journal);
  expect(continued.read().light).toBe("lantern");
  expect(continued.act({ kind: "put", objectId, containerId })).toMatchObject({
    turn: 5,
    inventory: [],
    // The chest stands open, so the lamp in it still lights the hall.
    look: { name: "Lighthouse hall" },
  });
  expect(continued.undo()).toMatchObject({
    turn: 4,
    inventory: [{ id: objectId }],
    look: { name: "Lighthouse hall" },
  });
  continued.act(north);
  continued.act({ kind: "move", exit: "south" });
  expect(continued.act({ kind: "extinguish", target: objectId })).toMatchObject({
    turn: 7,
    look: { name: "Darkness" },
    light: "dark",
  });
  expect(continued.availableActions()).toContainEqual(north);
  expect(continued.act(north)).toMatchObject({ turn: 8, score: 1, light: "daylight" });
  expect(continued.startOver()).toEqual(initial);
  expect(continued.act({ kind: "pickup", objectId }).refusal?.code).toBe("unknown-target");
});

it("replays discoveries, remembered passages and a score caused by hearing the hum stop", async () => {
  const stopped = { kind: "sound-stopped", soundId: "hum" } as const;
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) => ({
      ...room,
      dark: true,
      ...(room.id === "beacon.hall" ? { lights: ["beacon.gallery"] } : {}),
      exits: room.exits.map((exit) => ({ ...exit, lit: exit.name === "up" })),
    })),
    entities: policy.entities.map((item) => ({
      ...item,
      ...(item.id === hammer ? { light: { flame: true, heat: true } } : {}),
      ...(item.id === "beacon.axe-01" ? { discoverBy: "listen" as const } : {}),
      ...(["beacon.desk", "beacon.chair"].includes(item.id) ? { group: "shapes" } : {}),
    })),
    standingSounds: [
      {
        id: "hum",
        spaceId: "beacon.tower",
        radius: 2,
        silentWhenBurningIn: ["beacon.hall", "beacon.gallery"],
        description: "A low hum.",
        stopped: "Silence.",
        returned: "The hum returns.",
      },
    ],
    game: {
      points: [
        { id: "quiet", when: stopped },
        { id: "again", when: { kind: "sound-returned", soundId: "hum" } },
        { id: "found", when: { kind: "pickup", objectId: "beacon.axe-01" } },
      ],
    },
  }));
  const game = world.start(issuer);
  const initial = game.read();
  expect(initial).toMatchObject({
    sounds: ["A low hum."],
    look: { description: "It is too dark to see.", entities: [], exits: [] },
  });
  expect(game.act(north).refusal).toEqual({
    code: "too-dark",
    reason: "It is too dark to find that way.",
  });
  const takeAxe = { kind: "pickup", objectId: decodeOpaqueId("Axe", "ObjectId") } as const;
  expect(game.act(takeAxe).refusal).toEqual({
    code: "unknown-target",
    reason: "Try listening or feeling around here.",
  });
  game.act(pickup);
  const light = { kind: "light", target: hammer } as const;
  const extinguish = { kind: "extinguish", target: hammer } as const;
  const silence = {
    kind: "sound-stopped",
    text: "Silence.",
    cause: 3,
    act: "light",
    position: 4,
    sound: "A low hum.",
    distanceM: 3,
    exit: "north",
  };
  const lit = game.act(light);
  expect(lit).toMatchObject({
    look: { name: "Lighthouse hall" },
    changes: [silence],
    sounds: [],
    score: 1,
  });
  expect(JSON.stringify(lit)).not.toMatch(/beacon\.(axe|chair|desk)|"(Axe|Chair|Desk)"/u);
  expect(game.snapshot().journal.slice(3)).toEqual([
    {
      kind: "hearing",
      cause: 3,
      hearing: {
        ...stopped,
        personaId: "guest-1",
        spaceId: "beacon.hall",
        commandId: "3",
        text: "Silence.",
      },
    },
    { kind: "point", id: "quiet", cause: 4 },
  ]);
  expect(game.why()).toEqual([{ id: "quiet", cause: 4, event: stopped }]);
  expect(game.act({ kind: "pickup", objectId: decodeOpaqueId("Chair", "ObjectId") })).toMatchObject(
    {
      turn: 2,
      refusal: { code: "group", reason: "You cannot tell shapes apart in the light." },
    },
  );
  const returns = {
    kind: "sound-returned",
    text: "The hum returns.",
    cause: 6,
    act: "extinguish",
    position: 7,
    sound: "A low hum.",
    distanceM: 3,
    exit: "north",
  };
  expect(game.act(extinguish).changes).toEqual([returns]);
  expect(game.why()[1]).toEqual({
    id: "again",
    cause: 7,
    event: { kind: "sound-returned", soundId: "hum" },
  });
  expect(game.whySounds()).toEqual([silence, returns]);
  expect(game.act({ kind: "listen" }).found).toEqual([{ id: "visitor-object-9", name: "Axe" }]);
  expect(game.act(takeAxe).inventory.map(({ id }) => id)).toContain("visitor-object-9");
  expect(game.why()[2]?.event).toEqual({ kind: "pickup", objectId: "visitor-object-9" });
  game.act({ kind: "drop", objectId: hammer });
  expect(game.act(pickup).inventory.map(({ id }) => id)).toContain(hammer);
  game.act({ kind: "drop", objectId: hammer });
  expect(game.act(light).look).toMatchObject({ name: "Lighthouse hall" });
  expect(game.act(north).look).toMatchObject({ name: "Chart gallery" });
  expect(game.act(up).look).toMatchObject({ name: "Darkness" });
  expect(game.act({ kind: "move", exit: "down" }).look).toMatchObject({ name: "Chart gallery" });
  const live = game.snapshot();
  expect(world.replay(live.journal)).toStrictEqual(live);
  game.undo();
  expect(world.replay(game.snapshot().journal)).toStrictEqual(game.snapshot());
  expect(game.startOver()).toStrictEqual(initial);
  expect(game.whySounds()).toEqual([]);
  expect(game.act(takeAxe).refusal?.code).toBe("unknown-target");
  expect(world.replay(game.snapshot().journal)).toStrictEqual(game.snapshot());
});

it("follows a sounding object through carrying, daylight, dropping and placement", async () => {
  const containerId = decodeOpaqueId("beacon.chest", "ObjectId");
  const downExit = "__proto__";
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) => ({
      ...room,
      dark: room.id !== "beacon.tower",
      exits: room.exits.map((exit) => ({
        ...exit,
        name: exit.name === "down" ? downExit : exit.name,
        lit: true,
      })),
    })),
    entities: policy.entities.map((item) =>
      item.id === containerId ? { ...item, light: { flame: true, heat: true } } : item,
    ),
    standingSounds: [
      {
        id: "chime",
        entityId: hammer,
        radius: 1,
        silentWhenLit: true,
        description: "Ringing",
        stopped: "Quiet.",
        returned: "Again.",
        fromByExit: {
          north: "from the north.",
          [downExit]: "from below.",
          south: "from the south.",
        },
      },
    ],
  }));
  const game = world.start(issuer);
  const south = { kind: "move", exit: "south" } as const;
  const down = { kind: "move", exit: downExit } as const;
  expect(game.act(pickup).inventory.map(({ id }) => id)).toEqual([hammer]);
  expect(game.act(north).sounds).toEqual(["Ringing"]);
  expect(game.act({ kind: "drop", objectId: hammer }).inventory).toEqual([]);
  expect(game.act(south)).toMatchObject({
    sounds: ["Ringing from the north."],
    heard: [{ sound: "Ringing", text: "Ringing from the north.", exit: "north" }],
  });
  game.act(north);
  expect(game.act(up).sounds).toEqual(["Ringing from below."]);
  game.act(down);
  game.act(pickup);
  expect(game.act(up)).toMatchObject({
    sounds: [],
    changes: [{ kind: "sound-stopped", text: "Quiet.", act: "move", sound: "Ringing" }],
  });
  expect(game.act(down)).toMatchObject({
    sounds: ["Ringing"],
    changes: [{ kind: "sound-returned", text: "Again.", act: "move" }],
  });
  game.act(south);
  expect(game.act({ kind: "put", objectId: hammer, containerId })).toMatchObject({
    inventory: [],
    sounds: ["Ringing"],
  });
  expect(game.act({ kind: "light", target: containerId })).toMatchObject({
    sounds: [],
    changes: [{ kind: "sound-stopped", text: "Quiet.", act: "light" }],
  });
  expect(game.act({ kind: "extinguish", target: containerId })).toMatchObject({
    sounds: ["Ringing"],
    changes: [{ kind: "sound-returned", text: "Again.", act: "extinguish" }],
  });
  expect(game.act(north).sounds).toEqual(["Ringing from the south."]);
  expect(game.act(up).sounds).toEqual([]);
  const snapshot = game.snapshot();
  expect(world.replay(snapshot.journal)).toStrictEqual(snapshot);
});

it("scores actions by weight and restores the previous rank on undo", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
    ),
    game: {
      points: [
        ...["listen", "touch", "light", "extinguish"].map((sense) => ({
          id: sense,
          when: { kind: "sensed", sense },
        })),
        { id: "strike", value: 3, when: { kind: "use", use: "strike", targetId: "beacon.desk" } },
        { id: "leave", when: { kind: "drop", objectId: hammer } },
      ],
      maximumScore: 10,
      ranks: [
        { score: 7, title: "Keeper" },
        { score: 1, title: "Assistant" },
      ],
      win: { points: ["leave", "strike"] },
    },
  }));
  const game = world.start(issuer);
  expect(game.read()).not.toHaveProperty("rank");
  expect(game.act({ kind: "listen" })).toMatchObject({ score: 1, rank: "Assistant" });
  expect(game.act({ kind: "touch" }).score).toBe(2);
  game.act(pickup);
  expect(game.act({ kind: "light", target: hammer }).score).toBe(3);
  expect(game.act({ kind: "extinguish", target: hammer }).score).toBe(4);
  const strike = {
    kind: "use",
    use: "strike",
    toolId: hammer,
    targetId: decodeOpaqueId("beacon.desk", "ObjectId"),
  } as const;
  expect(game.act(strike)).toMatchObject({ score: 7, rank: "Keeper" });
  expect(game.undo()).toMatchObject({ score: 4, rank: "Assistant" });
  game.act(strike);
  expect(game.act({ kind: "drop", objectId: hammer })).toMatchObject({
    score: 8,
    maximumScore: 10,
    rank: "Keeper",
    outcome: "won",
  });
});

it("guards authored subjects and wording and replays only genuine hints", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    game: {
      points: [
        { id: "carry", when: pickup },
        { id: "climb", when: { kind: "moved", spaceId: "beacon.tower" } },
      ],
      hints: {
        policy: "authored",
        cost: 1,
        points: [
          {
            point: "carry",
            nudge: "Try a tool.",
            pointer: "Go to beacon.tower.",
            answer: "Take the hammer.",
          },
          { point: "climb", nudge: "Look up.", pointer: "Look higher.", answer: "Go up." },
        ],
      },
    },
  }));
  const game = world.start(issuer);
  const hidden = "Something you haven't found yet would help.";
  expect(game.hint()).toEqual({ hint: { level: "nudge", text: "Try a tool.", cost: 1 } });
  expect(game.hint()).toEqual({ hint: { level: "pointer", text: hidden, cost: 1 } });
  expect(game.hint()).toEqual({ hint: { level: "answer", text: "Take the hammer.", cost: 1 } });
  expect(game.act(pickup)).toMatchObject({ score: -2, turn: 1 });
  expect(game.hint()).toEqual({ hint: { level: "nudge", text: hidden, cost: 1 } });
  expect(game.undo().score).toBe(-4);
  const snapshot = game.snapshot();
  expect(world.replay(snapshot.journal)).toEqual(snapshot);
  expect(() =>
    world.replay(
      snapshot.journal.map((entry) =>
        entry.kind === "hint" ? { ...entry, text: "forged" } : entry,
      ),
    ),
  ).toThrow("Inconsistent game journal");
  expect(game.startOver().score).toBe(0);
});

it("restarts at a nudge after following the pending step by name despite an intervening listen", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "beacon.axe-01" ? { ...item, discoverBy: "touch" } : item,
    ),
    game: {
      points: [
        { id: "store", when: { kind: "put", objectId: hammer, containerId: "beacon.chest" } },
      ],
      win: { points: ["store"] },
      hints: { policy: "walkthrough" },
    },
  }));
  const game = world.start(issuer);
  game.hint();
  game.hint();
  expect(game.hint()).toMatchObject({ hint: { level: "answer", text: "Pick up Hammer." } });
  expect(game.act({ kind: "listen" }).turn).toBe(1);
  expect(
    game
      .act({ kind: "pickup", objectId: decodeOpaqueId("Hammer", "ObjectId") })
      .inventory.map(({ id }) => id),
  ).toEqual([hammer]);
  expect(game.hint()).toMatchObject({
    hint: { level: "nudge", text: "Consider where things belong." },
  });
});

const unseenHint = { hint: { text: "Something you haven't found yet would help." } };

it.each([
  { kind: "use", use: "strike", targetId: "beacon.desk" },
  { kind: "sensed", sense: "light" },
  { kind: "sensed", sense: "extinguish" },
  { kind: "moved", spaceId: "beacon.tower" },
])("withholds an authored hint until its particular prerequisites are known: %j", async (when) => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) =>
      room.id === "beacon.tower" ? { ...room, name: "Lighthouse hall" } : room,
    ),
    entities: policy.entities.map((item) =>
      item.id === hammer
        ? { ...item, discoverBy: "touch", light: { flame: true, heat: true } }
        : item,
    ),
    game: {
      points: [{ id: "next", when }],
      hints: {
        policy: "authored",
        points: [
          { point: "next", nudge: "Try again.", pointer: "Try harder.", answer: "Keep trying." },
        ],
      },
    },
  }));
  const game = world.start(issuer);
  expect(game.hint()).toMatchObject(unseenHint);
  game.act({ kind: "touch" });
  expect(game.hint()).toMatchObject(
    when.kind === "moved" ? unseenHint : { hint: { text: "Try again." } },
  );
});

it("filters embedded place names and undiscovered visitor handles in authored wording", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) => ({
      ...room,
      dark: true,
      name: room.id === "beacon.tower" ? "灯塔" : room.name,
    })),
    entities: policy.entities.map((item) =>
      item.id === "beacon.axe-01"
        ? { ...item, discoverBy: "touch" }
        : item.id === "beacon.desk"
          ? { ...item, group: "shapes" }
          : item,
    ),
    game: {
      points: [{ id: "hear", when: { kind: "sensed", sense: "listen" } }],
      hints: {
        policy: "authored",
        points: [
          {
            point: "hear",
            nudge: "去灯塔。",
            pointer: "Take visitor-object-9.",
            answer: "Take visitor-group-6.",
          },
        ],
      },
    },
  }));
  const game = world.start(issuer);
  expect([game.hint(), game.hint(), game.hint()]).toMatchObject([
    unseenHint,
    unseenHint,
    unseenHint,
  ]);
});

it("keeps a hints-off sentence naming the visible hall even when its words match the room ID", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) =>
      room.id === "beacon.hall" ? { ...room, name: "Beacon Hall" } : room,
    ),
    game: { hints: { policy: "off", offReason: "No hints in Beacon Hall." } },
  }));
  expect(world.start(issuer).hint()).toEqual({
    refusal: { code: "hints-off", reason: "No hints in Beacon Hall." },
  });
});

it("routes through seen rooms after undo and takes the shortest visible exit after resume", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) =>
      room.id === "beacon.tower"
        ? { ...room, exits: [...room.exits, { name: "slide", to: "beacon.hall" }] }
        : room,
    ),
  }));
  const game = world.start(issuer);
  expect(game.wayBack("Lantern room")).toBeNull();
  game.act(north);
  game.act(up);
  const resumed = world.resume(issuer, game.snapshot().journal);
  expect(resumed.wayBack("Lighthouse hall")).toEqual([{ exit: "slide", place: "Lighthouse hall" }]);
  resumed.undo();
  resumed.undo();
  expect(resumed.wayBack("Lighthouse hall")).toEqual([]);
  expect(resumed.wayBack("Lantern room")).toEqual([
    { exit: "north", place: "Chart gallery" },
    { exit: "up", place: "Lantern room" },
  ]);
  resumed.startOver();
  expect(resumed.wayBack("Lantern room")).toBeNull();
});

it("remembers paired returns in darkness without revealing other exits", async () => {
  const place = "Lighthouse hall";
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) => ({
      ...room,
      dark: room.id === "beacon.gallery",
      exits: room.exits.map((exit) =>
        ["north", "south"].includes(exit.name) ? { ...exit, name: "ladder" } : exit,
      ),
    })),
  }));
  const game = world.start(issuer);
  const ladder = { kind: "move", exit: "ladder" } as const;
  game.act(ladder);
  expect(game.availableActions()).toEqual([ladder, { kind: "listen" }, { kind: "touch" }]);
  expect(game.wayBack(place)).toEqual([{ exit: "ladder", place }]);
  game.act(ladder);
  game.act(ladder);
  expect(game.wayBack(place)).toEqual([{ exit: "ladder", place }]);
});

it("selects each of two rooms with the same name after resume", async () => {
  const place = "Lighthouse hall";
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) =>
      room.id === "beacon.tower" ? { ...room, name: place } : room,
    ),
  }));
  const game = world.start(issuer);
  game.act(north);
  game.act(up);
  game.undo();
  const resumed = world.resume(issuer, game.snapshot().journal);
  expect(resumed.wayBack(place)).toBeNull();
  expect(resumed.wayBack(place, 1)).toEqual([{ exit: "south", place }]);
  expect(resumed.wayBack(place, 2)).toEqual([{ exit: "up", place }]);
});

it("offers only accepted commands on perceived targets without playing them", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === hammer ? { ...item, discoverBy: "touch" } : item,
    ),
    game: { win: { kind: "moved", spaceId: "beacon.gallery" } },
  }));
  const game = world.start(issuer);
  const senses = [{ kind: "listen" }, { kind: "touch" }];
  const other = [
    { kind: "pickup", objectId: "beacon.chair" },
    { kind: "pickup", objectId: "beacon.axe-01" },
  ];
  expect(game.availableActions()).toEqual([north, ...senses, ...other]);
  game.act({ kind: "touch" });
  const before = game.snapshot();
  const objectId = "visitor-object-5";
  expect(game.availableActions()).toEqual([
    north,
    ...senses,
    { kind: "pickup", objectId },
    { kind: "use", toolId: objectId, targetId: "beacon.desk", use: "strike" },
    { kind: "use", toolId: objectId, targetId: "beacon.glass", use: "strike" },
    ...other,
  ]);
  expect(game.snapshot()).toEqual(before);
  game.act(north);
  expect(game.availableActions()).toEqual([]);
});

it("issues a distinct handle to each of two same-named things and moves only the one named", async () => {
  // The chair's id is the desk's name and the axe is called Chair too: neither the chair's id
  // nor its name picks it out, so the world issues it a handle, as it does a hidden thing.
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === hammer
        ? { ...item, discoverBy: "touch" }
        : item.id === "beacon.axe-01"
          ? { ...item, name: "Chair" }
          : item.id === "beacon.desk"
            ? { ...item, name: "beacon.chair" }
            : item,
    ),
  }));
  const game = world.start(issuer);
  const chairs = game.scene().things.filter(({ name }) => name === "Chair");
  expect(chairs.map(({ id }) => id)).toEqual([
    expect.stringMatching(/^visitor-object-\d+$/u),
    "beacon.axe-01",
  ]);
  const [chair, axe] = chairs.map(({ id }) => decodeOpaqueId(id, "ObjectId"));
  expect(game.scene().actions).toContainEqual({ kind: "pickup", objectId: chair });
  const held = (answer: ReturnType<typeof game.read>) => answer.inventory.map(({ id }) => id);
  expect(held(game.act({ kind: "pickup", objectId: chair! }))).toEqual(["beacon.chair"]);
  expect(game.scene().things).toContainEqual(expect.objectContaining({ id: axe, carried: false }));
  expect(game.scene().things).toContainEqual(expect.objectContaining({ id: chair, carried: true }));
  expect(held(game.act({ kind: "drop", objectId: chair! }))).toEqual([]);
  expect(held(game.act({ kind: "pickup", objectId: axe! }))).toEqual(["beacon.axe-01"]);
  expect(game.scene().things).toContainEqual(
    expect.objectContaining({ id: chair, carried: false }),
  );
  // No listed handle is a name.
  for (const { id, name } of game.scene().things) expect(id).not.toBe(name);
});

it("offers a lit exit of a dark room on first entry, with public place and exit handles", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((room) => ({
      ...room,
      dark: room.id === "beacon.hall",
      exits: room.exits.map((exit) => ({ ...exit, lit: exit.name === "north" })),
    })),
  }));
  const game = world.start(issuer);
  const dark = game.scene();
  expect(dark.place).toEqual({
    id: expect.stringMatching(/^visitor-place-\d+$/u),
    name: "Darkness",
    description: "It is too dark to see.",
  });
  expect(dark.exits).toEqual([
    { id: "north", name: "north", description: "You have not been this way yet." },
  ]);
  expect(dark.actions).toContainEqual(north);
  expect(game.act(north).refusal).toBeUndefined();
  const tower = game.scene();
  expect(tower.place?.id).not.toBe(dark.place?.id);
  expect(tower.exits).toContainEqual({
    id: "south",
    name: "south",
    description: "It leads to Lighthouse hall.",
  });
});

it("plays a cave through start, resume and replay, refusing one with non-cave rules", async () => {
  const { world, issuer } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((entity) =>
      entity.id === "beacon.lamp" ? { ...entity, light: { flame: true, heat: true } } : entity,
    ),
    game: {
      cave: {
        goal: "Bring back the glass.",
        lightId: "beacon.lamp",
        items: [
          "beacon.lamp",
          "beacon.hammer",
          "beacon.glass",
          "beacon.chair",
          "beacon.axe-01",
        ].map((id) => ({ id, weight: 1 })),
        treasures: ["beacon.glass"],
        guards: [
          {
            from: "beacon.hall",
            exit: "north",
            keyId: "beacon.hammer",
            refusal: "Bring the hammer.",
          },
        ],
        decisions: {
          tinker: {
            actorId: "beacon.master",
            fixed: "collect",
            route: ["beacon.hall", "beacon.gallery"],
            choir: "beacon.gallery",
            trinkets: ["beacon.chair"],
          },
          hermit: {
            actorId: "beacon.pilot",
            fixed: "request-fork",
            forkId: "beacon.axe-01",
            request: "Find the fork.",
            clue: "Go north.",
          },
        },
      },
    },
  }));
  const history = [{ kind: "started", ...issuer.issue() }] as const;
  const refusal = "Caves use only cave movement and item rules";
  expect(() => world.start(issuer)).toThrow(refusal);
  expect(() => world.resume(issuer, history)).toThrow(refusal);
  expect(() => world.replay(history)).toThrow(refusal);
});

it("names a referee discovery in the dark and never offers a strike the shared world would confirm", async () => {
  const action = "Sweep the floor with both hands.";
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
    entities: policy.entities.map((item) =>
      item.id === hammer ? { ...item, discoverBy: "touch" } : item,
    ),
    stateConditions: [
      { entityId: hammer, state: "found", actions: ["referee", "touch"], reason: "Feel for it." },
    ],
  }));
  const game = world.start(issuer);
  const menu = game.referee({ action });
  if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
  const [offer] = menu.request.offers;
  expect(offer).toMatchObject({ kind: "found" });
  const found = game.act({ kind: "referee", action, ruling: offer! });
  expect(found).toMatchObject({
    turn: 1,
    found: [{ id: "visitor-object-5", name: "Hammer" }],
    ruling: { changed: true, reason: "You discovered Hammer." },
  });
  const objectId = decodeOpaqueId("visitor-object-5", "ObjectId");
  expect(game.act({ kind: "pickup", objectId }).inventory.map(({ id }) => id)).toEqual([objectId]);

  const lit = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "beacon.desk" ? { ...item, irreversibleUses: ["strike"] } : item,
    ),
  }));
  const strike = lit.world.start(lit.issuer);
  const pair = { toolId: hammer, targetId: decodeOpaqueId("beacon.desk", "ObjectId") };
  expect(strike.referee({ action, ...pair })).toMatchObject({
    ok: false,
    refusal: { code: "no-effect" },
  });
  const ruling = { kind: "mark", grade: 1 } as const;
  expect(strike.act({ kind: "referee", action, ...pair, ruling })).toMatchObject({
    turn: 0,
    refusal: { code: "no-effect" },
  });
});

it("settles a words-only mark with a carried public handle and replays the selected pair", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === hammer ? { ...item, discoverBy: "touch" } : item,
    ),
  }));
  const game = world.start(issuer);
  game.act({ kind: "touch" });
  const toolId = decodeOpaqueId("visitor-object-5", "ObjectId");
  const targetId = decodeOpaqueId("beacon.desk", "ObjectId");
  game.act({ kind: "pickup", objectId: toolId });
  const action = "Scratch the desk with the hammer.";
  const ruling = { kind: "mark", grade: 1, toolId, targetId } as const;
  for (const hint of [{}, { toolId }, { targetId }]) {
    const menu = game.referee({ action, ...hint });
    if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
    expect(menu.request.offers).toContainEqual(expect.objectContaining(ruling));
    expect(JSON.stringify(menu.request)).not.toContain("beacon.hammer");
  }
  const before = game.snapshot();
  expect(
    game.act({ kind: "referee", action, ruling: { ...ruling, toolId: hammer } }),
  ).toMatchObject({
    refusal: { code: "referee-unavailable" },
  });
  expect(game.snapshot()).toStrictEqual(before);
  expect(game.act({ kind: "referee", action, ruling })).toMatchObject({
    turn: 3,
    ruling: { changed: true, mark: 1, toolId, targetId },
  });
  const snapshot = game.snapshot();
  expect(world.replay(snapshot.journal)).toStrictEqual(snapshot);
});

it("offers only the personally discovered hammer and desk after touch in darkness", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: space.id === "beacon.hall" })),
    entities: policy.entities.map((item) =>
      item.id === hammer || item.id === "beacon.desk" ? { ...item, discoverBy: "touch" } : item,
    ),
  }));
  const game = world.start(issuer);
  const action = "Scratch the desk with the hammer.";
  const marks = () => {
    const menu = game.referee({ action });
    if (!menu.ok) throw new Error(JSON.stringify(menu.refusal));
    return menu.request.offers.filter((offer) => offer.kind === "mark");
  };
  expect(marks()).toEqual([]);
  const toolId = "visitor-object-5";
  const targetId = "visitor-object-6";
  expect(game.act({ kind: "touch" }).found).toEqual([
    { id: toolId, name: "Hammer" },
    { id: targetId, name: "Desk" },
  ]);
  expect(marks()).toMatchObject(
    [1, 2, 3].map((grade) => ({ kind: "mark", grade, toolId, targetId })),
  );
});
