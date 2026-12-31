// test-tier: 1
// test-seconds: 20
// test-claim: In the dark a lone player finds an ordinary thing by touch, and loses it again on leaving the room.
// test-reason: The real guest tools fold private finds through the Worker, journal and PostgreSQL.
import { expect, it, onTestFinished } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { facts } from "./living-play.js";

it("names a loose thing in the dark only while the player's hands know where it is", async () => {
  const store = "beacon.store";
  const hammer = "beacon.hammer";
  const { call } = await (await guestWorlds(onTestFinished))("touch", true, undefined, {
    time: "play",
    facts: [...facts(hammer, { material: "steel" })],
    policy: ({ spaces }) => ({
      livingOnly: true,
      spaces: spaces.map(({ denyEntry, ...room }) =>
        room.id === store ? { ...room, dark: true } : { ...room, ...(denyEntry && { denyEntry }) },
      ),
    }),
  });
  const { token } = (await call("play_start", { time: "play" })).value;
  const act = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  const dark = async () => {
    const { look, may } = (await call("play_look", { token })).value;
    return {
      name: look.place.name,
      things: look.things.map(({ id }: { id: string }) => id),
      offered: may.act.some(
        (one: { act?: string; thingId?: string }) => one.act === "pickup" && one.thingId === hammer,
      ),
    };
  };
  const listed = { name: "Darkness", things: [hammer], offered: true };
  const nothing = { name: "Darkness", things: [], offered: false };
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act({ kind: "go", exit: "east" });
  await act({ kind: "carry", act: "drop", thingId: hammer });
  // Dropped in the dark, it is one more thing nobody sees.
  expect(await dark()).toEqual(nothing);
  expect(await act({ kind: "examine", target: hammer })).toMatchObject({ code: "unknown-target" });
  const found = { status: "committed", found: [{ id: hammer, name: "Hammer" }] };
  expect(await act({ kind: "touch" })).toMatchObject(found);
  expect(await dark()).toEqual(listed);
  await act({ kind: "go", exit: "west" });
  await act({ kind: "go", exit: "east" });
  expect(await dark()).toEqual(nothing);
  expect(await act({ kind: "touch" })).toMatchObject(found);
  expect(await act({ kind: "examine", target: hammer, sense: "touch" })).toMatchObject({
    text: "You look closely at Hammer. It is made of steel. It feels damp. It feels cold.",
  });
  expect(await act({ kind: "carry", act: "pickup", thingId: hammer })).toMatchObject({
    status: "committed",
  });
});
