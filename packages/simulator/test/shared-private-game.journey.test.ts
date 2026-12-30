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
  createRoundTable,
  createSimulatorPackPorts,
  seedGenesis,
} from "../src/index.js";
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
  return { definition, issuer, world: createPrivateGameWorld(definition, issuer) };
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
      ...(item.id === hammer ? { light: { flame: true, heat: true } } : {}),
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

  // Both reach for the hammer at once: Bo's arrives first, so Ada's is refused and told why.
  const pickup = { kind: "pickup", objectId: hammer } as const;
  expect(bo.act(pickup).inventory.map(({ id }) => id)).toEqual([hammer]);
  expect(ada.act(pickup)).toMatchObject({
    turn: 0,
    inventory: [],
    refusal: {
      code: "unknown-target",
      reason: "Since you last looked, Bo took the Hammer.",
    },
  });

  // Bo takes the lantern-hammer north and up; Ada stays in the hall.
  expect(bo.act(north)).toMatchObject({ guestId: "guest-2", turn: 3, score: 1 });
  const tower = bo.act(up);
  expect(tower).toMatchObject({ look: { spaceId: "beacon.tower" }, inventory: [{ id: hammer }] });
  expect(ada.read()).toMatchObject({ guestId: "guest-1", turn: 0, score: 1, inventory: [] });
  expect(ada.read().look).toMatchObject({ spaceId: "beacon.hall" });

  // A hint for each visitor is chosen from what that visitor has seen.
  expect(bo.hint()).toEqual({ hint: { level: "nudge", text: "TOWER", cost: 0 } });
  const unseen = "Something you haven't found yet would help.";
  expect(ada.hint()).toEqual({ hint: { level: "nudge", text: unseen, cost: 0 } });

  const lit = bo.act({ kind: "light", target: hammer });
  const won = { outcome: "won", score: 2, maximumScore: 2 };
  expect(lit).toMatchObject({ ...won, turn: 5 });
  // Her answer tells what she heard since she last acted, and nothing of who did it or how.
  const heardStop = {
    kind: "sound-stopped",
    text: "The hum stops.",
    cause: 7,
    position: 7,
    sound: "A low hum.",
    distanceM: 3,
    exit: "north",
  };
  const after = ada.read();
  expect(after).toMatchObject({ ...won, turn: 0, sounds: [] });
  expect(after.heardSince).toEqual([heardStop]);
  expect(after).not.toHaveProperty("changes");
  // Bo's own answer has it in `changes`; nobody else made him hear anything.
  expect([lit, bo.read()].map(({ heardSince }) => heardSince)).toEqual([undefined, undefined]);

  // The shared record: each hearing, one point credited to Bo who stopped the hum, Ada told of the win.
  const journal = ada.snapshot().journal;
  const light = journal.length - 5;
  const heard = (personaId: string, spaceId: string) => ({
    kind: "hearing",
    cause: light,
    hearing: { ...stopped, personaId, spaceId, commandId: String(light), text: "The hum stops." },
  });
  expect(journal.slice(light)).toEqual([
    heard("guest-1", "beacon.hall"),
    heard("guest-2", "beacon.tower"),
    { kind: "point", id: "quiet", cause: light + 2, by: "guest-2" },
    { kind: "won", cause: light, for: "guest-1", text: "Bo won the game." },
    { kind: "won", cause: light, for: "guest-2", text: "You won the game." },
  ]);
  const bo2 = { id: "visitor-person-2", name: "Bo", kind: "visitor" } as const;
  expect(journal.slice(1, 4)).toEqual([
    { kind: "joined", guestId: "guest-2", name: "Bo" },
    { kind: "perception", cause: 2, for: "guest-1", perception: { kind: "arrived", person: bo2 } },
    {
      kind: "action",
      action: { kind: "listen" },
      event: { kind: "sensed", sense: "listen" },
      facts: expect.any(Array),
      by: "guest-2",
    },
  ]);
  expect(journal).toContainEqual({ kind: "hint-request", by: "guest-1" });
  expect(
    journal.filter((entry) => entry.kind === "action").every((entry) => entry.by === "guest-2"),
  ).toBe(true);

  // Each visitor reads only their own entries, numbered from 1.
  const kinds = (game: typeof ada) => game.history().map(({ entry }) => entry.kind);
  expect(kinds(ada)).toEqual([
    ...["started", "perception", "perception", "perception"],
    ...["hint-request", "hint", "hearing", "won"],
  ]);
  expect(kinds(bo)).toEqual([
    ...["joined", "action", "action", "action", "point", "action"],
    ...["hint-request", "hint", "action", "hearing", "point", "won"],
  ]);
  const hum = { kind: "sound-stopped", text: "The hum stops.", act: "light", sound: "A low hum." };
  expect(lit.changes).toEqual([{ ...hum, cause: 9, position: 10 }]);
  expect(bo.whySounds()).toEqual([{ ...hum, cause: 9, position: 10 }]);
  // Ada heard the hum stop; what Bo did to stop it is not hers to know.
  expect(ada.whySounds()).toEqual([heardStop]);
  expect(bo.why()).toEqual([
    { id: "charts", cause: 4, event: { kind: "moved", spaceId: "beacon.gallery" }, by: "guest-2" },
    { id: "quiet", cause: 10, event: stopped, by: "guest-2" },
  ]);
  expect(ada.why()).toEqual([]);
  expect(ada.hintCosts()).toEqual([{ cause: 5, cost: 0 }]);
  expect(bo.hintCosts()).toEqual([{ cause: 7, cost: 0 }]);
  expect(ada.perceptions()).toEqual([
    { position: 2, cause: 2, perception: { kind: "arrived", person: bo2 } },
    {
      position: 3,
      cause: 3,
      perception: { kind: "act", person: bo2, text: "Bo took the Hammer." },
    },
    { position: 4, cause: 4, perception: { kind: "left", person: bo2 } },
    { position: 7, cause: 7, perception: { kind: "heard", text: "The hum stops." } },
    { position: 8, cause: 8, perception: { kind: "won", text: "Bo won the game." } },
  ]);
  expect(ada.perceptions(7)).toEqual(ada.perceptions().slice(4));
  expect(bo.perceptions()).toEqual([
    { position: 10, cause: 9, perception: { kind: "heard", text: "The hum stops." } },
    { position: 12, cause: 9, perception: { kind: "won", text: "You won the game." } },
  ]);
  // What only Bo found appears nowhere in what Ada reads.
  for (const read of [
    ada.read(),
    ada.history(),
    ada.why(),
    ada.whySounds(),
    ada.perceptions(),
    ada.hintCosts(),
  ])
    expect(JSON.stringify(read)).not.toMatch(/Axe|visitor-object-9|listen/u);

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
  // Won with every seat taken: the game is finished, not merely full.
  expect(world.join(issuer, ada)).toEqual({
    ok: false,
    refusal: { code: "game-finished", reason: "This game is over." },
  });

  expect(world.replay(journal)).toEqual(ada.snapshot());
  const resumed = world.resume(issuer, journal);
  const again = resumed.visitor("guest-2")!;
  for (const [before, after] of [
    [ada, resumed],
    [bo, again],
  ] as const) {
    expect(after.read()).toEqual(before.read());
    expect(after.snapshot()).toEqual(before.snapshot());
    expect(after.history()).toEqual(before.history());
    expect(after.why()).toEqual(before.why());
    expect(after.whySounds()).toEqual(before.whySounds());
    expect(after.perceptions()).toEqual(before.perceptions());
    expect(after.hintCosts()).toEqual(before.hintCosts());
  }
});

it("a settled round's reads tell each visitor the sound changes they heard, their own too", async () => {
  const kinds = ["light", "wait"];
  const { definition, issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
    ),
    standingSounds: [
      {
        id: "hum",
        spaceId: "beacon.gallery",
        radius: 1,
        silentWhenBurningIn: ["beacon.hall"],
        description: "A low hum.",
        stopped: "The hum stops.",
        returned: "The hum returns.",
      },
    ],
    game: {
      visitors: { maximum: 2 },
      rounds: { orders: { maximum: 2, kinds }, waitMinutes: 60 },
    },
  }));
  const ada = world.start(issuer, { name: "Ada" });
  const joined = world.join(issuer, ada, { name: "Bo" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const table = createRoundTable(ada, definition, 0);
  const wait = { kind: "wait" };
  expect(table.order("guest-1", 1, [{ kind: "light", target: hammer }, wait], 1).ok).toBe(true);
  expect(table.order("guest-2", 1, [wait, wait], 2).ok).toBe(true);
  const heard = { kind: "sound-stopped", text: "The hum stops.", exit: "north" };
  expect(ada.read().heardSince).toMatchObject([{ ...heard, act: "light" }]);
  const [others] = joined.session.read().heardSince!;
  expect(others).toMatchObject(heard);
  expect(others).not.toHaveProperty("act");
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

it("names a group's collective name taken", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === "beacon.desk" || item.id === "beacon.chair" ? { ...item, group: "shapes" } : item,
    ),
    game: { visitors: { maximum: 2 } },
  }));
  const taken = { code: "name-taken", reason: "That name is already used in this game." };
  expect(world.nameRefusal("Shapes")).toEqual(taken);
  const game = world.start(issuer);
  expect(world.join(issuer, game, { name: " SHAPES " })).toEqual({ ok: false, refusal: taken });
});

it("keeps each visitor's sight and refusals true to the record, and names every actor", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    game: { visitors: { maximum: 4 } },
  }));
  const pickup = { kind: "pickup", objectId: hammer } as const;
  const drop = { kind: "drop", objectId: hammer } as const;
  const south = { kind: "move", exit: "south" } as const;
  const names = (answer: ReturnType<PlayableGame["read"]>) =>
    answer.look.ok ? answer.look.entities.map(({ name }) => name) : [];
  const things = (game: PlayableGame) => game.scene().things.map(({ name }) => name);

  // Ada carries the hammer north before anyone joins; her actions then name her.
  const ada = world.start(issuer, { name: "Ada" });
  ada.act(pickup);
  ada.act(north);
  const bo = joined(world.join(issuer, ada, { name: "Bo" }));
  const actions = ada.snapshot().journal.filter((entry) => entry.kind === "action");
  expect(actions.map((entry) => entry.kind === "action" && entry.by)).toEqual([
    "guest-1",
    "guest-1",
  ]);

  // A guest id the issuer got wrong changes nothing in the game.
  const before = ada.snapshot().journal;
  const issue = issuer.issue;
  issuer.issue = () => ({ gameId: "game-9", guestId: " guest-9 " });
  expect(() => world.join(issuer, ada, { name: "Dee" })).toThrow();
  issuer.issue = issue;
  expect(ada.snapshot().journal).toEqual(before);
  expect(world.replay(before)).toEqual(ada.snapshot());

  // Bo never saw the hammer; Ada brings it back to the hall and drops it beside him.
  expect(names(bo.read())).not.toContain("Hammer");
  ada.act(south);
  ada.act(drop);
  expect(names(bo.read())).toContain("Hammer");
  expect(things(bo)).toContain("Hammer");

  // Bo takes it and Cal, newly arrived, listens: Ada is shown only what she can still reach,
  // and told that Bo's turn, not Cal's, made her strike impossible.
  const cal = joined(world.join(issuer, ada, { name: "Cal" }));
  bo.act(pickup);
  expect(names(ada.read())).not.toContain("Hammer");
  expect(things(ada)).not.toContain("Hammer");
  cal.act({ kind: "listen" });
  const strike = {
    kind: "use",
    toolId: hammer,
    targetId: decodeOpaqueId("beacon.desk", "ObjectId"),
    use: "strike",
  } as const;
  const live = ada.act(strike);
  expect(live.refusal?.reason).toMatch(/^Since you last looked, Bo took the Hammer\./u);
  // Resuming the record gives Ada the same answer.
  const resumed = world.resume(issuer, bo.snapshot().journal);
  expect(resumed.act(strike)).toEqual(live);
  expect(resumed.visitor("guest-2")!.scene()).toEqual(bo.scene());
});

it("names the turn whose change still stands, or nobody when the action was never possible since", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    game: { visitors: { maximum: 4 } },
  }));
  const pickup = { kind: "pickup", objectId: hammer } as const;
  const drop = { kind: "drop", objectId: hammer } as const;
  const strike = {
    kind: "use",
    toolId: hammer,
    targetId: decodeOpaqueId("beacon.desk", "ObjectId"),
    use: "strike",
  } as const;
  const ada = world.start(issuer, { name: "Ada" });
  const bo = joined(world.join(issuer, ada, { name: "Bo" }));
  const cal = joined(world.join(issuer, ada, { name: "Cal" }));
  ada.act({ kind: "listen" });

  // Bo takes the hammer and drops it, then Cal takes it: Cal's turn is the one that stands.
  bo.act(pickup);
  bo.act(drop);
  cal.act(pickup);
  const taken = ada.act(strike);
  expect(taken.refusal?.reason).toMatch(/^Since you last looked, Cal took the Hammer\./u);

  // Already impossible at Ada's last turn and never possible since: the plain refusal.
  ada.act({ kind: "listen" });
  bo.act({ kind: "listen" });
  const plain = ada.act(strike);
  expect(plain.refusal?.reason).toBeDefined();
  expect(plain.refusal?.reason).not.toMatch(/Since you last looked/u);
  expect(world.resume(issuer, ada.snapshot().journal).visitor("guest-1")!.scene()).toEqual(
    ada.scene(),
  );
});

type PlayableGame = ReturnType<Awaited<ReturnType<typeof lighthouse>>["world"]["start"]>;

function joined(
  result: { ok: true; session: PlayableGame } | { ok: false; refusal: { reason: string } },
) {
  if (!result.ok) throw new Error(result.refusal.reason);
  return result.session;
}

it("decides each earlier turn with the turns that stood then, so the last turn's change is named", async () => {
  const { issuer, world } = await lighthouse((policy) => ({
    ...policy,
    game: { visitors: { maximum: 2 } },
  }));
  const strike = {
    kind: "use",
    toolId: hammer,
    targetId: decodeOpaqueId("beacon.desk", "ObjectId"),
    use: "strike",
  } as const;
  const ada = world.start(issuer, { name: "Ada" });
  const bo = joined(world.join(issuer, ada, { name: "Bo" }));
  // Both wait beside the hammer until one turn is left, Ada's the last of them.
  for (let turn = 1; turn < 255; turn++) (turn % 2 ? bo : ada).act({ kind: "listen" });
  ada.act({ kind: "listen" });
  expect(ada.standing()).toEqual({ turns: 255, finished: false });
  // Bo takes it on the game's last turn: Ada is told the game is over and what Bo did.
  bo.act({ kind: "pickup", objectId: hammer });
  expect(ada.standing()).toEqual({ turns: 256, finished: true });
  const refusal = ada.act(strike).refusal;
  expect(refusal?.code).toBe("turn-limit");
  expect(refusal?.reason).toBe(
    "Since you last looked, Bo took the Hammer. The game is over: it reached its turn limit.",
  );
});

it("lets visitors in one place see and hear each other, whisper, give and share a light", async () => {
  const shared = (give: "allow" | "deny") =>
    lighthouse((policy) => ({
      ...policy,
      spaces: policy.spaces.map((space) =>
        space.id === "beacon.gallery" ? { ...space, dark: true } : space,
      ),
      entities: policy.entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      mobility: {
        ...policy.mobility!,
        bindings: policy.mobility!.bindings.map((binding) =>
          binding.scopeType === "world"
            ? { ...binding, rules: { ...binding.rules, give } }
            : binding,
        ),
      },
      game: { visitors: { maximum: 3 } },
    }));
  const { issuer, world } = await shared("allow");
  const ada = world.start(issuer, { name: "Ada" });
  const bo = joined(world.join(issuer, ada, { name: "Bo" }));
  const cal = joined(world.join(issuer, ada, { name: "Cal" }));
  const [ada1, bo2, cal3] = ["Ada", "Bo", "Cal"].map(
    (name, index) => ({ id: `visitor-person-${index + 1}`, name, kind: "visitor" }) as const,
  );
  const since = (game: PlayableGame) => {
    const at = game.history().length;
    return () => game.perceptions(at).map(({ perception }) => perception);
  };
  const play = (game: PlayableGame, ...actions: Parameters<PlayableGame["act"]>[0][]) => {
    for (const action of actions) expect(game.act(action).refusal).toBeUndefined();
  };
  expect(ada.read().people).toEqual([bo2, cal3]);
  expect(cal.read().people).toEqual([ada1, bo2]);
  expect(ada.perceptions().map(({ perception }) => perception)).toEqual([
    { kind: "arrived", person: bo2 },
    { kind: "arrived", person: cal3 },
  ]);

  // In the lit hall Ada sees each of Bo's acts; Cal is the one offered the hammer, and takes it.
  const pickup = { kind: "pickup", objectId: hammer } as const;
  const chest = decodeOpaqueId("beacon.chest", "ObjectId");
  const desk = decodeOpaqueId("beacon.desk", "ObjectId");
  let seen = since(ada);
  const told = since(cal);
  play(bo, pickup, { kind: "drop", objectId: hammer }, pickup);
  play(bo, { kind: "put", objectId: hammer, containerId: chest }, pickup);
  play(bo, { kind: "use", toolId: hammer, targetId: desk, use: "strike" });
  play(bo, { kind: "light", target: hammer }, { kind: "extinguish", target: hammer });
  play(bo, { kind: "give", objectId: hammer, characterId: "visitor-person-3" });
  expect(seen()).toEqual(
    [
      ...["Bo took the Hammer.", "Bo dropped the Hammer.", "Bo took the Hammer."],
      ...["Bo put the Hammer in the Chest.", "Bo took the Hammer."],
      ...["Bo used the Hammer on the Desk.", "Bo lit the Hammer.", "Bo put out the Hammer."],
      "Bo offered the Hammer to Cal.",
    ].map((text) => ({ kind: "act", person: bo2, text })),
  );
  expect(told().at(-1)).toEqual({
    kind: "act",
    person: bo2,
    text: "Bo offers you the Hammer. You can accept or decline.",
  });
  expect(cal.read().inventory).toEqual([]);
  seen = since(ada);
  play(cal, { kind: "accept", personId: "visitor-person-2", help: "give", objectId: hammer });
  expect(seen()).toEqual([
    { kind: "act", person: cal3, text: "Cal said yes to Bo, and took the Hammer." },
  ]);
  expect(cal.read().inventory.map(({ id }) => id)).toEqual([hammer]);

  // Words said aloud reach everyone there; a whisper's words only the one it names.
  seen = since(ada);
  const heard = since(cal);
  play(bo, { kind: "say", text: "Meet me upstairs." });
  play(bo, { kind: "whisper", personId: "visitor-person-3", text: "Bring the light." });
  expect(seen()).toEqual([
    { kind: "speech", speaker: bo2, text: "Meet me upstairs." },
    { kind: "act", person: bo2, text: "Bo whispered to Cal." },
  ]);
  expect(heard()).toEqual([
    { kind: "speech", speaker: bo2, text: "Meet me upstairs." },
    { kind: "speech", speaker: bo2, text: "Bring the light.", private: true },
  ]);

  // Ada waits in the dark gallery: she hears nothing said below and sees no one come in.
  play(ada, north);
  seen = since(ada);
  play(bo, { kind: "say", text: "Ada?" });
  expect(bo.act({ kind: "whisper", personId: "visitor-person-1", text: "Hi" }).refusal).toEqual({
    code: "not-present",
    reason: "Choose another visitor in this room.",
  });
  expect(bo.act({ kind: "whisper", personId: "visitor-person-9", text: "Hi" }).refusal).toEqual({
    code: "unknown-character",
    reason: "No one here answers to that name.",
  });
  play(bo, north);
  expect(seen()).toEqual([]);
  expect(ada.read()).toMatchObject({ light: "dark", people: [bo2] });

  // Cal carries the burning hammer up: it lights the gallery for Ada, and leaves it dark again.
  play(cal, { kind: "light", target: hammer }, north);
  expect(ada.read()).toMatchObject({ light: "lantern", people: [bo2, cal3] });
  play(cal, { kind: "move", exit: "south" });
  const light = { kind: "light", light: "lantern", text: "Light reaches you now." } as const;
  const dark = { kind: "light", light: "dark", text: "It is dark here now." } as const;
  const lit = [{ kind: "arrived", person: cal3 }, light, { kind: "left", person: cal3 }, dark];
  expect(seen()).toEqual(lit);
  // The same reading gives a character's feed: the keeper, had it stood in the gallery.
  const keeper = decodeOpaqueId("beacon.keeper", "WorldPersonaId");
  const gallery = decodeOpaqueId("beacon.gallery", "SpaceId");
  expect(ada.feedFor!({ personaId: keeper, spaceId: gallery })).toEqual(lit);

  const journal = ada.snapshot().journal;
  expect(JSON.stringify([ada.read(), ada.history(), ada.perceptions()])).not.toMatch(
    /guest-2|guest-3/u,
  );
  expect(world.replay(journal)).toEqual(ada.snapshot());
  expect(world.resume(issuer, journal).visitor("guest-3")!.perceptions()).toEqual(
    cal.perceptions(),
  );

  // Where the pack's rules forbid giving, a gift is refused.
  const denied = await shared("deny");
  const dee = denied.world.start(denied.issuer, { name: "Dee" });
  const eve = joined(denied.world.join(denied.issuer, dee, { name: "Eve" }));
  play(eve, pickup);
  expect(
    eve.act({ kind: "give", objectId: hammer, characterId: "visitor-person-1" }).refusal?.code,
  ).toBe("policy-denied");
});
