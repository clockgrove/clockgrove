// test-tier: 1
// test-seconds: 11
// test-claim: A lid and a cover interrupt light without revealing actors in another room.
// test-reason: The guest tool must use the openings at each journal event.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("shows who shuts the lid or covers a lit opening", { timeout: 60000 }, async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer",
    chest = "beacon.chest",
    hall = "beacon.hall",
    gallery = "beacon.gallery",
    board = "beacon.axe-01";
  const { call } = await (await guestWorlds(onTestFinished))("light", true, undefined, {
    policy: ({ spaces, entities }) => ({
      carrying: true,
      fastenings: [
        { id: "lid", kind: "latch", on: { entityId: chest }, withstands: 10, fastened: false },
      ],
      spaces: spaces.map((room) =>
        room.id === hall
          ? {
              ...room,
              dark: true,
              exits: room.exits.map((exit) =>
                exit.name === "north" ? { ...exit, lit: true, way: { covers: [board] } } : exit,
              ),
            }
          : room.id === gallery
            ? { ...room, lights: [hall] }
            : room,
      ),
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
      ),
    }),
  });
  const a = (await call("shared_join")).value,
    b = (await call("shared_join")).value;
  const who = "Guest " + a.personaId.slice(14, 20);
  const seen = async () => (await call("shared_look", { token: b.token })).value.perceived;
  const act = async (action: object) => {
    const { value } = await call("play_act", { token: a.token, action });
    expect(value.outcome, JSON.stringify([action, value.outcome?.reason])).toMatchObject({
      status: "committed",
    });
  };
  await act({ kind: "light", target: hammer });
  await act({ kind: "put", objectId: hammer, containerId: chest });
  await act({ kind: "fasten", target: chest });
  expect(await seen()).toContain(`${who} fastens Chest. It is dark here now.`);
  await act({ kind: "unfasten", target: chest });
  expect(await seen()).toContain(`${who} unfastens Chest. Light reaches you now.`);
  await act({ kind: "take-out", objectId: hammer, containerId: chest });
  await act({ kind: "carry", act: "pickup", thingId: board });
  expect(await seen()).toContain(`${who} uncovers the way north by lifting Axe.`);
  await act({ kind: "go", exit: "north" });
  await act({ kind: "carry", act: "drop", thingId: hammer });
  await seen();
  await act({ kind: "extinguish", target: hammer });
  expect(await seen()).toEqual(["It is dark here now."]);
  await act({ kind: "light", target: hammer });
  expect(await seen()).toEqual(["Light reaches you now."]);
  await act({ kind: "go", exit: "south" });
  await act({ kind: "brace", objectId: board, exit: "north" });
  expect(await seen()).toContain(`${who} covers the way north with Axe. It is dark here now.`);
});
