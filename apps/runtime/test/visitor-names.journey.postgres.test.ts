// test-tier: 1
// test-seconds: 20
// test-claim: Guests receive authored name readings in looks, known exits and witnessed handling.
// test-reason: Served tools reconstruct witnesses from the PostgreSQL journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("keeps name readings in looks, exits and witnessed handling", async ({ onTestFinished }) => {
  const hammer = "beacon.hammer",
    chest = "beacon.chest";
  const { call } = await (await guestWorlds(onTestFinished))("readings", true, undefined, {
    time: "play",
    policy: (policy) => ({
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
        item.id === hammer
          ? { ...item, proper: true }
          : item.id === chest
            ? { ...item, article: "that" }
            : item,
      ),
    }),
  });
  const a = (await call("shared_join")).value,
    b = (await call("shared_join")).value;
  const before = (await call("shared_look", { token: b.token })).value;
  expect(before.place).toMatchObject({ proper: true });
  expect(before.exits).toContainEqual(expect.objectContaining({ article: "yon" }));
  expect(before.things).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: hammer, proper: true }),
      expect.objectContaining({ id: chest, article: "that" }),
    ]),
  );
  for (const action of [
    { kind: "carry", act: "pickup", thingId: hammer },
    { kind: "put", objectId: hammer, containerId: chest },
  ]) {
    expect((await call("play_act", { token: a.token, action })).value.outcome.status).toBe(
      "committed",
    );
  }
  const after = (await call("shared_look", { token: b.token })).value;
  expect(after.perceived).toContain(
    `Guest ${a.personaId.slice(14, 20)} puts Hammer in that Chest.`,
  );
});
