import {
  buildWorldPack,
  decodeResource,
  parseRounds,
  parseVisitorPolicy,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  createPrivateGameWorld,
  createRoundTable,
  createSimulatorPackPorts,
  type PlayableGameSession,
  type RoundTable,
  resumeRoundTable,
  seedGenesis,
} from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { lighthouseSource } from "./fixtures/winnability.js";

const day = 24 * 60 * 60_000;
const start = Date.UTC(2026, 11, 23, 9);
const kinds = ["say", "drop", "pickup", "move", "wait"];

// Four Valleys' pace: one set of orders a day, here on the shared lighthouse.
async function lighthouse(rounds: Record<string, unknown>, hidden?: string) {
  const source = await lighthouseSource((policy) => ({
    ...policy,
    // A thing found only by listening: the world then names things by issued handles.
    entities: policy.entities.map((item) =>
      item.id === hidden ? { ...item, discoverBy: "listen" } : item,
    ),
    game: {
      visitors: { maximum: 3 },
      rounds: { orders: { maximum: 2, kinds }, waitMinutes: 1440, ...rounds },
    },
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
  const definition = {
    state: seeded.value.bundle.state,
    policy: { ...policy, spaceDefinitions: validated.value.spaces },
  };
  const issuer = {
    serial: 0,
    issue: () => ({ gameId: "game-1", guestId: `guest-${++issuer.serial}` }),
  };
  const world = createPrivateGameWorld(definition, issuer);
  const ada = world.start(issuer, { name: "Ada" });
  const join = (name: string) => {
    const joined = world.join(issuer, ada, { name });
    if (!joined.ok) throw new Error(joined.refusal.reason);
    return joined.session;
  };
  const bo = join("Bo");
  return { definition, issuer, world, ada, bo, join };
}

/** Everything a visitor can ask of the game and the round, as they would see it. */
function answers(session: PlayableGameSession, table: RoundTable, now: number) {
  const { guestId } = session.read();
  return JSON.stringify([
    session.read(),
    session.scene(),
    session.history(),
    session.perceptions(),
    session.why(),
    session.whySounds(),
    session.standing(),
    session.visitors(),
    session.availableActions(),
    table.view(guestId, now),
    table.report(guestId, now),
    table.why(guestId, now),
  ]);
}

it("declares rounds in the pack and refuses a declaration it cannot play", () => {
  expect(parseRounds({ orders: { maximum: 2, kinds }, waitMinutes: 1440 }, "game.rounds")).toEqual({
    orderers: "everyone",
    orders: { maximum: 2, kinds },
    sequence: kinds,
    conflicts: "none",
    waitMinutes: 1440,
    missing: "hold",
  });
  const refused = (rounds: unknown) => {
    try {
      parseRounds(rounds, "game.rounds");
    } catch (error) {
      return (error as { path: string }).path;
    }
    return undefined;
  };
  const orders = { maximum: 2, kinds };
  expect(refused({ orders, waitMinutes: 43_201 })).toBe("game.rounds.waitMinutes");
  expect(refused({ orders: { maximum: 17, kinds }, waitMinutes: 60 })).toBe(
    "game.rounds.orders.maximum",
  );
  expect(refused({ orders: { maximum: 1, kinds: ["fly"] }, waitMinutes: 60 })).toBe(
    "game.rounds.orders.kinds[0]",
  );
  expect(refused({ orders, waitMinutes: 60, sequence: ["say"] })).toBe("game.rounds.sequence");
  expect(refused({ orders, waitMinutes: 60, missing: "forfeit" })).toBe("game.rounds.missing");
});

it("keeps orders secret, lets them change until everyone commits, and settles clashes by the pack's rule", async () => {
  const { definition, ada, bo } = await lighthouse({
    sequence: ["say", "drop", "pickup", "move", "wait"],
  });
  const table = createRoundTable(ada, definition, start);
  const [a, b] = ["guest-1", "guest-2"];
  expect(table.view(b, start)).toEqual({
    round: 1,
    state: "open",
    closesAt: start + day,
    ordering: true,
    orders: null,
  });
  const before = answers(bo, table, start + 1);
  const planted = [
    { kind: "say", text: "PLANTED-ORDER-7" },
    { kind: "pickup", objectId: "beacon.hammer" },
  ];
  expect(table.order(a, 1, [{ kind: "fly" }], start + 1).ok).toBe(false);
  expect(table.order(a, 1, planted, start + 1)).toEqual({
    ok: true,
    view: { round: 1, state: "open", closesAt: start + day, ordering: true, orders: planted },
  });
  const after = answers(bo, table, start + 2);
  expect(after).toBe(before);
  expect(after).not.toContain("PLANTED");
  // Changing and withdrawing are still Ada's alone, and the round stays open.
  expect(table.withdraw(a, 1, start + 3).ok).toBe(true);
  expect(table.view(a, start + 3).orders).toBeNull();
  expect(table.order(a, 1, planted, start + 4).ok).toBe(true);
  expect(answers(bo, table, start + 5)).toBe(before);
  // Bo's commit closes the round: both take the Hammer in step 2, so neither does.
  const bos = [
    { kind: "say", text: "Hello." },
    { kind: "pickup", objectId: "beacon.hammer" },
  ];
  expect(table.order(b, 1, bos, start + 6).view).toMatchObject({
    round: 2,
    closesAt: start + 6 + day,
    orders: null,
  });
  expect(table.order(b, 1, bos, start + 7)).toMatchObject({
    ok: false,
    refusal: { code: "round-closed", reason: "That round has closed; this is round 2." },
  });
  expect(table.why(a, start + 7)).toEqual([
    "Step 1: your order to say PLANTED-ORDER-7 happened.",
    "Step 2: your order to pickup beacon.hammer clashed with another order for beacon.hammer; this game stops every order in a clash.",
  ]);
  const report = table.report(b, start + 7)!;
  expect(report).toMatchObject({ round: 1, closedAt: start + 6, closedBy: "everyone", gave: true });
  expect(report.outcomes.map(({ result }) => result)).toEqual(["done", "clashed"]);
  expect(report.perceived.map(({ perception }) => perception)).toEqual([
    {
      kind: "speech",
      speaker: { id: "visitor-person-1", name: "Ada", kind: "visitor" },
      text: "PLANTED-ORDER-7",
    },
  ]);
  expect(bo.read().inventory).toEqual([]);
  expect(ada.read().inventory).toEqual([]);
});

it("waits days at no cost, survives a restart, tells who agreed, and applies the missing rule", async () => {
  const { definition, issuer, world, ada, join } = await lighthouse({
    conflicts: "seat",
    missing: "leave",
  });
  const cal = join("Cal");
  const table = createRoundTable(ada, definition, start);
  table.notify("guest-3", true);
  expect(table.takeNotices()).toEqual([
    {
      guestId: "guest-3",
      round: 1,
      closesAt: start + day,
      text: "Round 1 is open: give your orders.",
    },
  ]);
  const hammer = { kind: "pickup", objectId: "beacon.hammer" };
  table.order("guest-1", 1, [hammer], start + 1);
  table.order("guest-3", 1, [hammer], start + 2);
  // Nothing runs while the round waits: a day later it is open, with the orders as given.
  expect(table.due()).toBe(start + day);
  expect(table.view("guest-1", start + day - 1)).toMatchObject({ round: 1, orders: [hammer] });
  const stored = { journal: ada.snapshot().journal, record: table.record() };
  // The server restarts: the game resumes from its journal and the round from its record.
  const resumed = world.resume(issuer, stored.journal);
  const again = resumeRoundTable(resumed, definition, stored.record);
  expect(again.view("guest-1", start + day)).toMatchObject({ round: 2, closesAt: start + 2 * day });
  expect(again.report("guest-1", start + day)).toMatchObject({
    round: 1,
    closedAt: start + day,
    closedBy: "time",
  });
  expect(again.why("guest-1", start + day)).toEqual([
    "Step 1: your order to pickup beacon.hammer happened. It clashed with another order and this game gives a clash to whoever joined first.",
  ]);
  expect(again.why("guest-3", start + day)).toEqual([
    "Step 1: your order to pickup beacon.hammer clashed with another order for beacon.hammer; this game gives a clash to whoever joined first.",
  ]);
  expect(again.why("guest-2", start + day)).toEqual([
    "You gave no orders in time, so you left the game, as this game rules.",
  ]);
  expect(resumed.visitors().map(({ name }) => name)).toEqual(["Ada", "Cal"]);
  expect(resumed.read().inventory.map(({ id }) => id)).toEqual(["beacon.hammer"]);
  // Cal, who agreed to messages, is told round 2 is open; Ada, who did not, is not.
  expect(again.takeNotices()).toEqual([
    {
      guestId: "guest-3",
      round: 2,
      closesAt: start + 2 * day,
      text: "Round 2 is open: give your orders.",
    },
  ]);
  expect(cal.read().guestId).toBe("guest-3");
});

it("settles the same orders and state the same way, whoever sent first", async () => {
  const play = async (first: "guest-1" | "guest-2") => {
    const { definition, ada } = await lighthouse({ conflicts: "lot" });
    const table = createRoundTable(ada, definition, start);
    const orders = {
      "guest-1": [
        { kind: "pickup", objectId: "beacon.hammer" },
        { kind: "move", exit: "north" },
      ],
      "guest-2": [
        { kind: "pickup", objectId: "beacon.hammer" },
        { kind: "say", text: "Mine." },
      ],
    };
    const second = first === "guest-1" ? "guest-2" : "guest-1";
    table.order(first, 1, [{ kind: "say", text: "Changed my mind." }], start + 1);
    table.order(first, 1, orders[first], start + 2);
    table.order(second, 1, orders[second], start + 3);
    return JSON.stringify([ada.snapshot().journal, table.record().last]);
  };
  const [one, other] = [await play("guest-1"), await play("guest-2")];
  expect(other).toBe(one);
  expect(one).toContain('"result":"clashed"');
  expect(one).not.toContain("Changed my mind.");
});

it("clashes by what each visitor's act resolves, and tells each only their own part", async () => {
  const { definition, ada, bo } = await lighthouse(
    { orders: { maximum: 1, kinds: [...kinds, "put"] } },
    "beacon.axe-01",
  );
  ada.act({ kind: "listen" });
  bo.act({ kind: "listen" });
  const table = createRoundTable(ada, definition, start);
  // Bo names the Axe by the handle his look shows it by; Ada by its id.
  const handle = bo.scene().things.find(({ name }) => name === "Axe")!.id;
  expect(handle).toMatch(/^visitor-object-/);
  table.order("guest-1", 1, [{ kind: "pickup", objectId: "beacon.axe-01" }], start + 1);
  table.order("guest-2", 1, [{ kind: "pickup", objectId: handle }], start + 2);
  expect(table.report("guest-1", start + 2)!.outcomes[0]!.result).toBe("clashed");
  expect([...ada.read().inventory, ...bo.read().inventory]).toEqual([]);
  // Ada's put also names the Chest; Bo, who only reached for the Hammer, hears of the Hammer.
  const put = { kind: "put", objectId: "beacon.hammer", containerId: "beacon.chest" };
  table.order("guest-1", 2, [put], start + 3);
  table.order("guest-2", 2, [{ kind: "pickup", objectId: "beacon.hammer" }], start + 4);
  expect(table.why("guest-2", start + 4)).toEqual([
    "Step 1: your order to pickup beacon.hammer clashed with another order for beacon.hammer; this game stops every order in a clash.",
  ]);
  // A returned view is a copy: editing it changes nothing committed.
  const view = table.order("guest-1", 3, [{ kind: "wait" }], start + 5).view;
  (view.orders as unknown[]).push({ kind: "say", text: "SMUGGLED" });
  expect(table.view("guest-1", start + 5).orders).toEqual([{ kind: "wait" }]);
  expect(JSON.stringify(table.record())).not.toContain("SMUGGLED");
});

it("reports to every present visitor and retires a departed visitor's consent", async () => {
  const { definition, ada, join } = await lighthouse({ orderers: "leader" });
  const cal = join("Cal");
  const table = createRoundTable(ada, definition, start);
  table.notify("guest-3", true);
  cal.leave();
  table.order("guest-1", 1, [{ kind: "say", text: "Follow me." }], start + 1);
  const bos = table.report("guest-2", start + 1)!;
  expect(bos).toMatchObject({ round: 1, ordering: false, gave: false, outcomes: [] });
  expect(bos.perceived.map(({ perception }) => perception)).toMatchObject([{ text: "Follow me." }]);
  expect(table.why("guest-2", start + 1)).toEqual(["This round was not yours to order."]);
  expect(table.record().consent).toEqual([]);
  expect(table.takeNotices()).toEqual([]);
});

it("skips ahead only over rounds that repeat, settling them as stepping through would", async () => {
  const play = async (rounds: Record<string, unknown>, stepwise: boolean) => {
    const { definition, ada, bo, join } = await lighthouse(rounds);
    join("Cal");
    const table = createRoundTable(bo, definition, start);
    ada.leave();
    if (stepwise) for (const n of [1, 2]) table.view("guest-2", start + n * day);
    table.view("guest-2", start + 3 * day);
    return { record: table.record(), visitors: bo.visitors().map(({ name }) => name) };
  };
  // Ada, round 1's only orderer, has left: round 2 is Bo's, and he gives none, so he leaves.
  const leader = { orderers: "leader", missing: "leave" };
  const [jumped, stepped] = [await play(leader, false), await play(leader, true)];
  expect(jumped).toEqual(stepped);
  expect(jumped.visitors).toEqual(["Cal"]);
  // Nobody orders and everyone holds: the latest settlement is the last round that closed.
  const [held, walked] = [await play({}, false), await play({}, true)];
  expect(held).toEqual(walked);
  expect(held.record).toMatchObject({ round: 4, last: { round: 3, closedAt: start + 3 * day } });
});

it("reads a guest's orders only from what they committed, whatever their id", async () => {
  const { definition, issuer, world, ada } = await lighthouse({});
  issuer.issue = () => ({ gameId: "game-1", guestId: "constructor" });
  const joined = world.join(issuer, ada, { name: "Cal" });
  if (!joined.ok) throw new Error(joined.refusal.reason);
  const table = createRoundTable(ada, definition, start);
  table.order("guest-1", 1, [{ kind: "wait" }], start + 1);
  table.order("guest-2", 1, [{ kind: "wait" }], start + 2);
  expect(table.view("constructor", start + 3)).toMatchObject({ round: 1, orders: null });
});
