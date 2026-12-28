// test-tier: 1
// test-seconds: 48
// test-claim: A burning lamp in an open chest warns each room privately and a pour ends its flame immediately.
// test-reason: Guest perceptions and replay depend on the PostgreSQL event boundary.
import { expect, it, type TestContext } from "vitest";
import { gallery, hall, journey, hammer as lamp } from "./living-play.js";

const low = "The brass lamp sputters.";
const out = "The brass lamp dies.";
const light = { kind: "light", target: lamp };
const chest = "beacon.chest";
const minute = { kind: "sleep", minutes: 1 };

function start(ctx: TestContext, soundOnly?: true) {
  return journey(ctx, {
    ...(soundOnly && { soundOnly }),
    stacks: { hammer: ["oil", 2, { lowAt: 1, low, out }] },
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      carrying: true,
      actLengths: {
        light: 0,
        move: 0,
        placeInContainer: 0,
        pickup: 0,
        "amount-divide": 0,
        "amount-join": 0,
      },
      fastenings: [
        { id: "lid", kind: "latch", on: { entityId: chest }, withstands: 10, fastened: false },
      ],
      spaces: spaces.map((room) =>
        room.id === hall
          ? { ...room, dark: true, lights: [gallery] }
          : room.id === gallery
            ? { ...room, dark: true }
            : room,
      ),
      entities: entities.map((item) =>
        item.id === lamp ? { ...item, name: "Brass lamp", light: true } : item,
      ),
    }),
    behavior: {
      processes: [
        {
          id: "wick",
          firstAtMs: 60000n,
          periodMs: 60000n,
          principalId: "steward",
          command: {
            type: "amount.settle",
            payload: {
              schemaVersion: 1,
              kind: "oil",
              objectId: lamp,
              quantity: 1,
              change: "use",
              when: { burning: true },
            },
          },
        },
      ],
    },
  });
}

it("warns both rooms when the lamp burns inside an open chest", async (ctx) => {
  const { act, run, see, replays } = await start(ctx);
  const bo = await run("play_join", { name: "Bo" });
  const cal = await run("play_join", { name: "Cal" });
  await act(light);
  await act({ kind: "put", objectId: lamp, containerId: chest });
  await act({ kind: "go", exit: "north" }, undefined, bo.token);
  const heard = async (token: string) => (await see("play_look", token)).perceived;
  for (const { token } of [bo, cal])
    await act({ kind: "sleep", allowSkip: true }, undefined, token);

  expect((await act(minute)).light).toBe("lantern");
  expect((await act(minute)).light).toBe("dark");
  expect(await heard(cal.token)).toEqual([low, out]);
  expect(await heard(bo.token)).toEqual(["The light grows dim.", "It is dark here now."]);
  await replays();
});

it("ends the light in the pour before the next burn", async (ctx) => {
  const { act, run, ada, replays, see } = await start(ctx);
  const { oil, witness } = await preparePour(act, run);
  const poured = await run("play_act", {
    token: ada.token,
    action: { kind: "amount-join", objectId: lamp, withObjectId: oil.id },
  });
  expect(poured.outcome).toMatchObject({ status: "committed" });
  expect(poured.look.counted).toContainEqual(expect.objectContaining({ id: lamp, count: 0 }));
  expect(poured.look.counted).toContainEqual(expect.objectContaining({ id: oil.id, count: 2 }));
  expect(poured.look.light).toBe("dark");
  expect((await see("play_look", witness.token)).perceived).toContain(out);
  expect(poured.items).toContainEqual(expect.objectContaining({ text: out }));
  await replays();
});

async function preparePour(
  act: Awaited<ReturnType<typeof start>>["act"],
  run: Awaited<ReturnType<typeof start>>["run"],
) {
  await act(light);
  await act({ kind: "carry", act: "pickup", thingId: lamp });
  const divided = await act({ kind: "amount-divide", objectId: lamp, quantity: 1 });
  const oil = divided.counted.find(({ id }: { id: string }) => id !== lamp);
  const witness = await run("play_join", { name: "Bo" });
  return { oil, witness };
}

it("withholds anonymous darkness when the pack admits only sound", async (ctx) => {
  const { act, run, see } = await start(ctx, true);
  const { oil, witness } = await preparePour(act, run);
  await act({ kind: "go", exit: "north" }, undefined, witness.token);
  expect((await act({ kind: "amount-join", objectId: lamp, withObjectId: oil.id })).light).toBe("dark");
  expect((await see("play_look", witness.token)).perceived).toEqual([]);
});
