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

  // Both reach for the hammer at once: Bo's arrives first, so Ada's is refused and told why.
  const pickup = { kind: "pickup", objectId: hammer } as const;
  expect(bo.act(pickup).inventory.map(({ id }) => id)).toEqual([hammer]);
  expect(ada.act(pickup)).toMatchObject({
    turn: 0,
    inventory: [],
    refusal: {
      code: "unknown-target",
      reason: "Try listening or feeling around here. Since you last looked, Bo took the Hammer.",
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
  expect(ada.read()).toMatchObject({ ...won, turn: 0, sounds: [] });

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
  expect(journal).toContainEqual({ kind: "hint-request", by: "guest-1" });
  expect(
    journal.filter((entry) => entry.kind === "action").every((entry) => entry.by === "guest-2"),
  ).toBe(true);

  // Each visitor reads only their own entries, numbered from 1.
  const kinds = (game: typeof ada) => game.history().map(({ entry }) => entry.kind);
  expect(kinds(ada)).toEqual(["started", "hint-request", "hint", "hearing", "won"]);
  expect(kinds(bo)).toEqual([
    ...["joined", "action", "action", "action", "point", "action"],
    ...["hint-request", "hint", "action", "hearing", "point", "won"],
  ]);
  const hum = { kind: "sound-stopped", text: "The hum stops.", act: "light" };
  expect(lit.changes).toEqual([{ ...hum, cause: 9, position: 10 }]);
  expect(bo.whySounds()).toEqual([{ ...hum, cause: 9, position: 10 }]);
  // Ada heard the hum stop; what Bo did to stop it is not hers to know.
  expect(ada.whySounds()).toEqual([
    { kind: "sound-stopped", text: "The hum stops.", cause: 4, position: 4 },
  ]);
  expect(bo.why()).toEqual([
    { id: "charts", cause: 4, event: { kind: "moved", spaceId: "beacon.gallery" }, by: "guest-2" },
    { id: "quiet", cause: 10, event: stopped, by: "guest-2" },
  ]);
  expect(ada.why()).toEqual([]);
  expect(ada.hintCosts()).toEqual([{ cause: 2, cost: 0 }]);
  expect(bo.hintCosts()).toEqual([{ cause: 7, cost: 0 }]);
  expect(ada.perceptions()).toEqual([
    { position: 4, cause: 4, perception: { kind: "heard", text: "The hum stops." } },
    { position: 5, cause: 5, perception: { kind: "won", text: "Bo won the game." } },
  ]);
  expect(ada.perceptions(4)).toEqual(ada.perceptions().slice(1));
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
  expect(live.refusal?.reason).toMatch(/ Since you last looked, Bo took the Hammer\.$/u);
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
  expect(taken.refusal?.reason).toMatch(/ Since you last looked, Cal took the Hammer\.$/u);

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
    "The game is over: it reached its turn limit. Since you last looked, Bo took the Hammer.",
  );
});
