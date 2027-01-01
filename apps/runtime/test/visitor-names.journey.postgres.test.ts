// test-tier: 1
// test-seconds: 20
// test-claim: Guests receive authored name readings in acts, notebook entries, looks, known exits, witnessed handling and a resident's own acts.
// test-reason: Served tools reconstruct witnesses from the PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("keeps name readings in looks, exits and witnessed handling", async ({ onTestFinished }) => {
  const hammer = "beacon.hammer",
    chest = "beacon.chest",
    keeper = "beacon.master";
  const { call } = await (await guestWorlds(onTestFinished))("readings", true, undefined, {
    time: "play",
    bell: true,
    modelsOff: true,
    facts: [{ subject: hammer, fact: "mass", value: 1800, secret: true }],
    policy: (policy) => ({
      notebook: true,
      spaces: policy.spaces.map((space) =>
        space.id === policy.entrySpaceId
          ? {
              ...space,
              proper: true,
              exits: space.exits.map((exit) => ({ ...exit, showsDestination: true })),
            }
          : { ...space, article: "yon" },
      ),
      entities: policy.entities.map((item) =>
        item.id === "beacon.axe-01"
          ? { ...item, name: "humming stone", article: "the", discoverBy: "listen" }
          : item.id === hammer
            ? { ...item, proper: true }
            : item.id === chest
              ? { ...item, article: "that", light: { flame: true, heat: true } }
              : item.id === keeper
                ? { ...item, name: "Watch", article: "the", manner: { heeds: ["go" as const] } }
                : item,
      ),
    }),
  });
  const a = (await call("play_join")).value,
    b = (await call("play_join")).value;
  const before = (await call("scene", { token: b.token })).value;
  expect(before.place).toMatchObject({ proper: true });
  expect(before.exits).toContainEqual(expect.objectContaining({ article: "yon" }));
  expect(before.things).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: hammer, proper: true }),
      expect.objectContaining({ id: chest, article: "that" }),
    ]),
  );
  const texts: string[] = [];
  const play = async (action: object) => {
    const { outcome } = (await call("play_act", { token: a.token, action })).value;
    expect(outcome.status).toBe("committed");
    texts.push(outcome.text);
  };
  for (const action of [
    { kind: "carry", act: "pickup", thingId: hammer },
    { kind: "put", objectId: hammer, containerId: chest },
  ])
    await play(action);
  expect(before.residents).toContainEqual({
    id: keeper,
    name: "Watch",
    article: "the",
    kind: "inhabitant",
  });
  const go = { kind: "ask", characterId: keeper, act: "go", exit: "north" };
  expect((await call("play_act", { token: a.token, action: go })).value.outcome).toMatchObject({
    status: "committed",
    text: "The Watch is looking for food, and will go after that.",
  });
  const after = (await call("scene", { token: b.token })).value;
  // Its walk and its meals are told in words, by the name it was given.
  expect(after.perceived).toContain("The Watch stops.");
  expect(after.perceived).toContain("The Watch uses some of Larder.");
  expect(after.perceived.join()).not.toMatch(/\w\.\w/u);
  expect(after.perceived).toContain(
    `Guest ${a.personaId.slice(14, 20)} puts Hammer in that Chest.`,
  );
  for (const action of [
    { kind: "take-out", objectId: hammer, containerId: chest },
    { kind: "listen" },
    { kind: "light", target: chest },
    { kind: "extinguish", target: chest },
  ])
    await play(action);
  const expected = [
    "You put Hammer in that Chest.",
    "You take Hammer out of that Chest. It has some weight to it.",
    "You listen. You find the humming stone.",
    "You lit that Chest.",
    "You put out that Chest.",
  ];
  expect(texts).toEqual(["You pick up Hammer. It has some weight to it.", ...expected]);
  const { entries, acts } = (await call("play_notebook", { token: a.token })).value;
  expect(entries).toContainEqual(
    expect.objectContaining({ text: "You listen. You find the humming stone.", heard: true }),
  );
  expect(acts.map(({ outcome }: { outcome: { text?: string } }) => outcome.text)).toEqual(
    expect.arrayContaining(expected),
  );
});
