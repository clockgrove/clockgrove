// test-tier: 1 (30s)
// test-reason: Runs a school fair through visitor commands and world time.
// test-seconds: 6
// test-claim: Voted stall fees settle once per keeper or paid period, renew from the paid end and leave stock and takings with the keeper on closure.
import { createWorldState } from "@clockgrove/domain";
import { stallTerms } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { ada, birth, bob, item, ownership, policy, thing, World } from "./ownership-world.js";

const post = { stockId: "logs", tillId: "coins", unitPrice: 2 };
const settingId = "table";
const purseId = "wallet";
async function fair(timed: boolean) {
  const shops = {
    schemaVersion: 1,
    money: "coin",
    listings: [],
    stallFees: [
      {
        tillId: "fund",
        amount: 2,
        bySetting: { settingId, amounts: { low: 2, high: 3 } },
        ...(timed && { durationMs: 1000, warnMs: 200 }),
      },
    ],
  } as const;
  const map = {
    ...policy,
    entities: [
      ...policy.entities,
      item(purseId),
      item("fund"),
      item("sample"),
      item("cash"),
      item("basket"),
    ],
    commons: {
      builderRoles: [],
      residentRoles: ["student"],
      claimable: [],
      lots: [],
      materials: [],
      recipes: [],
      quorum: 2,
      settings: [
        {
          id: settingId,
          kind: "choice",
          name: "Table fee",
          initial: "low",
          options: ["low", "high"].map((id) => ({ id, label: id })),
        },
      ],
    },
  };
  const world = new World(
    ownership,
    createWorldState({
      ...birth,
      commons: {
        owners: [],
        rooms: [],
        objects: [],
        consumed: [],
        settings: [{ settingId, optionId: "low" }],
        proposals: [],
        made: 0,
        proposed: 0,
      },
      entities: [
        ...birth.entities.map((row) =>
          row.objectId === "logs" || row.objectId === "coins"
            ? { ...row, physics: { ...row.physics, material: "oak", breakable: false } }
            : row,
        ),
        thing("sample", {
          physics: { ...thing("sample").physics, material: "oak", breakable: false },
          resource: { kind: "log", quantity: 1 },
        }),
        thing("cash", { resource: { kind: "coin", quantity: 6 } }),
        thing("basket", { resource: { kind: "log", quantity: 1 } }),
        thing(purseId, { resource: { kind: "coin", quantity: 5 } }),
        thing("fund", { resource: { kind: "coin", quantity: 1 } }, 1),
      ],
    } as never),
    map,
    ["student"],
  );
  Object.assign(world.behavior.policy, { shops });
  for (const one of [ada, bob]) expect(await world.act(one, "visitor.join", {})).toBe("");
  for (const objectId of ["logs", "coins", "sample", purseId]) {
    expect(await world.hand(ada, "pickup", objectId)).toBe("");
    expect(await world.say(ada, "own-claim", { objectId })).toBe("");
    if (objectId !== purseId) expect(await world.hand(ada, "drop", objectId)).toBe("");
  }
  const balances = () =>
    [purseId, "fund", "logs", "coins"].map((id) => world.thing(id).resource?.quantity);
  const terms = (who = ada) => stallTerms(world.state, shops, who.personaId);
  const open = (extra: object = {}) => world.say(ada, "stall-post", { ...post, ...extra });
  for (const id of ["cash", "basket"]) expect(await world.hand(bob, "pickup", id)).toBe("");
  const buy = (stockId: string) =>
    world.say(bob, "stall-buy", { stockId, unitPrice: 2, purseId: "cash", receiveId: "basket" });
  return { world, balances, terms, open, buy };
}

it("extends the school table through a vote and closes it at the paid end", async () => {
  const { world, balances, terms, open, buy } = await fair(true);
  const start = world.state.simulationTime;
  const advance = async (ms: bigint) =>
    expect(
      await world.act(null, "world.advance", {
        targetTime: start + ms,
        maxInputs: 100,
        maxEvents: 1000,
      }),
    ).toBe("");
  expect(await open()).toContain("2 coin");
  expect(world.state.stalls).toBeUndefined();
  expect(balances()).toEqual([5, 1, 9, 9]);
  expect(await open({ fee: 2, purseId })).toBe("");
  expect(balances()).toEqual([3, 3, 9, 9]);
  expect(await world.say(ada, "propose", { settingId, optionId: "high" })).toBe("");
  expect(await world.say(bob, "vote", { proposalId: "proposal-1", choice: "yes" })).toBe("");
  expect(terms()).toMatchObject({ amount: 3, paid: true, until: start + 1000n });
  expect(await open({ unitPrice: 4 })).toBe("");
  expect(await open({ renewFee: 2, purseId })).toContain("3 coin");
  expect(world.state.stalls).toMatchObject([{ unitPrice: 4 }]);
  expect(balances()).toEqual([3, 3, 9, 9]);
  expect(await open({ stockId: "sample" })).toBe("");
  expect(await buy("sample")).toBe("");
  expect(world.state.stalls).toBeUndefined();
  expect(await open()).toBe("");
  expect(balances()).toEqual([3, 3, 9, 11]);
  await advance(800n);
  expect(terms()?.warning).toBe(true);
  expect(await open({ renewFee: 3, purseId })).toBe("");
  expect(terms()).toMatchObject({ until: start + 2000n, warning: false });
  expect(balances()).toEqual([0, 6, 9, 11]);
  await advance(1999n);
  expect(terms()).toMatchObject({ paid: true, warning: true });
  expect(await world.act(ada, "visitor.leave", {})).toBe("");
  await advance(2000n);
  expect(await world.act(ada, "visitor.join", {})).toBe("");
  expect(await world.hand(ada, "pickup", purseId)).toBe("");
  expect(terms()).toMatchObject({ paid: false, closed: true });
  expect(await buy("logs")).toContain("no longer available");
  expect(await open({ fee: 3, purseId })).toContain("3 coin");
  expect(terms()?.closed).toBe(true);
  expect(world.thing("cash").resource?.quantity).toBe(4);
  expect(world.thing("basket").resource?.quantity).toBe(2);
  expect(balances()).toEqual([0, 6, 9, 11]);
  for (const id of ["logs", "coins"]) {
    expect(world.owner(id)).toEqual(["ada", "claim"]);
    expect(world.thing(id).spaceId).toBe(birth.entities.find((e) => e.objectId === id)?.spaceId);
  }
  await world.replays();
});

it("keeps the once-only fair fee with the pupil after withdrawal", async () => {
  const { world, balances, terms, open } = await fair(false);
  expect(await open({ fee: 2, purseId })).toBe("");
  expect(await world.say(ada, "stall-withdraw", {})).toBe("");
  expect(terms()?.paid).toBe(true);
  expect(terms(bob)?.paid).toBe(false);
  expect(await open()).toBe("");
  expect(balances()).toEqual([3, 3, 9, 9]);
  await world.replays();
});
