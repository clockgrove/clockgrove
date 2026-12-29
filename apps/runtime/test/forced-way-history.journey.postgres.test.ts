// test-tier: 1
// test-seconds: 12
// test-claim: Both a forcer and a witness remember only displacements on their own side.
// test-reason: Two players on opposite sides of a way need real journal projections.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("records the shift on the visible side of a forced way", async ({ onTestFinished }) => {
  const thing = "beacon.chair",
    cover = "beacon.axe-01",
    hammer = "beacon.hammer";
  const { call } = await (await guestWorlds(onTestFinished))("force", true, undefined, {
    time: "play",
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      carrying: true,
      notebook: true,
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, toolUses: ["pry"] } : item,
      ),
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              exits: room.exits.map((exit) =>
                exit.name === "north" ? { ...exit, way: { covers: [cover] } } : exit,
              ),
            }
          : room,
      ),
    }),
    facts: [
      { subject: cover, fact: "mass", value: 500 },
      { subject: cover, fact: "material", value: "wood" },
      { subject: thing, fact: "mass", value: 5000 },
      { subject: thing, fact: "material", value: "oak" },
      { subject: thing, fact: "size", value: "armful" },
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
    ],
  });
  const join = async () => (await call("shared_join")).value.token;
  const here = await join(),
    there = await join();
  const act = async (token: string, action: object) => {
    const { outcome } = (await call("play_act", { token, action })).value;
    expect(outcome, JSON.stringify([action, outcome])).toMatchObject({ status: "committed" });
  };
  await act(there, { kind: "carry", act: "pickup", thingId: hammer });
  await act(there, { kind: "force", target: "north", toolId: hammer });
  await act(there, { kind: "go", exit: "north" });
  await act(here, { kind: "carry", act: "pickup", thingId: thing });
  await act(here, { kind: "brace", objectId: thing, exit: "north" });
  await act(there, { kind: "force", target: "south" });
  const history = async (token: string, thingId = thing) =>
    (await call("play_why", { token, thing: thingId })).value.entries.map(
      (e: { text: string }) => e.text,
    );
  expect(await history(there, cover)).toContain("Axe shifts aside as the way is forced open.");
  const shifted = "Chair shifts aside as the way is forced open.";
  expect(await history(here)).toContain(shifted);
  expect(await history(there)).not.toContain(shifted);
});
