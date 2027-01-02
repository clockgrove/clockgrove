// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 3
// test-claim: Living acts reach only the thing or way named, warn before a move breaks something and spare protected things.
import { expect, it } from "vitest";
import { chairSource } from "../../simulator/test/damage-inputs.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { living } from "./living-lighthouse.js";

const glass = "beacon.glass",
  axe = "beacon.axe-01",
  chest = "beacon.chest",
  chair = "beacon.chair",
  toolId = "beacon.hammer",
  characterId = "beacon.master";

async function play(items: Record<string, object>, more = {}) {
  const frail = { subject: chest, fact: "mass", status: "confirmed", value: 200 } as const;
  const source = await editVisitorPolicy(await chairSource({}, [frail]), (policy) => ({
    ...policy,
    entities: policy.entities.map((item) => ({ ...item, ...items[item.id] })),
    ...more,
  }));
  const world = await living(source);
  await world.join("ada");
  const act = (type: string, body: object) => world.act("ada", `visitor.${type}`, body);
  const move = (kind: string, objectId = glass) => act("mobility", { action: { kind, objectId } });
  return { world, act, move };
}

it("means the named way or thing, and fastens a lock by its word", async () => {
  const on = { spaceId: "beacon.hall", exit: "north" };
  const lock = { id: "gate", kind: "lock", withstands: 90, fastened: true, on, word: "Silver key" };
  const names = { [chest]: { name: "Chart of the North" }, [glass]: { name: "beacon.lamp" } };
  const { act, move } = await play(names, { fastenings: [lock] });
  const refusals = async (target: string) => [
    (await move("pickup", target)).refusal,
    (await move("drop", target)).refusal,
    (await act("examine", { target })).refusal,
    (await act("commons", { action: { kind: "own-claim", objectId: target } })).refusal,
  ];
  expect(await refusals("beacon.lamp")).toEqual(await refusals("nothing"));
  expect((await move("pickup")).code).toBeUndefined();
  expect(await refusals("beacon.lamp")).toEqual(await refusals("nothing"));
  const reason = "Letters are cut around it, as if it waits for a word.";
  expect((await act("unfasten", { target: "north" })).refusal?.reason).toContain(reason);
  await act("say", { text: lock.word });
  const fasten = (more = {}) => act("fasten", { target: "north", ...more });
  for (const more of [{}, { word: "Silver" }])
    expect((await fasten(more)).refusal).toMatchObject({ code: "fastened", reason });
  const shut = await fasten({ word: " SILVER  key" });
  expect(shut).toMatchObject({ fastening: "fastened" });
  expect(JSON.stringify(shut.events.map((e) => e.payload))).not.toMatch(/silver/iu);
});

it("warns of what a move breaks and spares what is protected", async () => {
  const { world, act, move } = await play({
    [characterId]: { manner: { heeds: ["take", "drop"] } },
    [chair]: { irreversibleUses: ["strike"] },
    [axe]: { protected: true, media: { kind: "recording", transcript: "A song." } },
  });
  const ask = (kind: string, confirm = {}) =>
    act("ask", { characterId, action: { kind, objectId: glass }, ...confirm });
  expect((await ask("take")).code).toBeUndefined();
  const warned = await ask("drop");
  expect(warned.refusal?.reason).toBe("This will permanently break the dropped item.");
  const broke = await ask("drop", { confirmCommandId: warned.commandId });
  expect(world.thing(`${glass}.heap`)?.physics?.mass).toBe(40);
  expect(broke.perceived.map(([, type]) => type)).toEqual(["visitor.mobility", "visitor.use"]);
  for (const thing of [toolId, axe]) await move("pickup", thing);
  const hit = await act("use", { action: { kind: "hit", toolId, targetId: chair } });
  expect(hit.refusal?.reason).toBe("This will permanently change Chair.");
  const mend = { kind: "mend", toolId, targetId: "beacon.desk", materialId: axe };
  expect((await act("use", { action: mend })).code).toBe("sealed");
  expect((await act("tear", { target: axe })).code).toBe("sealed");
  const put = { kind: "placeInContainer", objectId: axe, containerId: chest };
  const reason = "This will permanently break Chest.";
  expect((await act("mobility", { action: put })).refusal?.reason).toBe(reason);
});
